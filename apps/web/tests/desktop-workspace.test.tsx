import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { Link, MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, AppProviders, AppRoutes } from "../src/App";
import { PikaApi } from "../src/lib/api";
import type { DesktopConfig, DesktopNotificationPayload, DesktopState, PikaDesktopBridge } from "../src/lib/desktop";
import { classifyImageSrc } from "../src/lib/safe-image";
import { NodesClient } from "../src/nodes/client";
import { MemoryKeyStore } from "../src/nodes/identity";
import { NodesClientFactory } from "../src/nodes/runtime";
import type { WebSocketLike } from "../src/nodes/socket";
import { nodeSocketUrl } from "../src/nodes/socket";
import { firstRender } from "./support/render";
import { createFakeServer } from "./support/server";

function LocationProbe() {
	const loc = useLocation();
	return <output data-testid="loc">{loc.pathname}{loc.search}</output>;
}

function makeBridge(
	initial: DesktopConfig,
	overrides: Partial<PikaDesktopBridge> = {},
): {
	bridge: PikaDesktopBridge;
	emitConfig: (next: DesktopConfig) => void;
	emitNavigate: (route: string) => void;
	emitToggle: () => void;
	signOutSpy: ReturnType<typeof vi.fn>;
	startPairingSpy: ReturnType<typeof vi.fn>;
	cancelPairingSpy: ReturnType<typeof vi.fn>;
	badgeSpy: ReturnType<typeof vi.fn>;
	notifySpy: ReturnType<typeof vi.fn>;
	closeNotifSpy: ReturnType<typeof vi.fn>;
} {
	const configListeners = new Set<(c: DesktopConfig) => void>();
	const navListeners = new Set<(r: string) => void>();
	const toggleListeners = new Set<() => void>();
	let current = initial;
	const signOutSpy = vi.fn(async () => {
		current = { ...current, paired: false };
		for (const fn of configListeners) fn(current);
		return current;
	});
	const startPairingSpy = vi.fn(async (serverUrl?: string) => {
		if (serverUrl) current = { ...current, origin: serverUrl };
		return { ok: true as const, config: { ...current, paired: true } };
	});
	const cancelPairingSpy = vi.fn(async () => {});
	const badgeSpy = vi.fn();
	const notifySpy = vi.fn((_p: DesktopNotificationPayload) => {});
	const closeNotifSpy = vi.fn((_id: string) => {});

	const bridge: PikaDesktopBridge = {
		platform: "darwin",
		getConfig: async () => current,
		setServerUrl: async (url) => ({ ok: true, config: { ...current, origin: url } }),
		startPairing: startPairingSpy,
		cancelPairing: cancelPairingSpy,
		signOut: signOutSpy,
		openExternal: vi.fn(async () => {}),
		createWebSocket: vi.fn(
			(_url: string) =>
				({
					readyState: 1,
					onopen: null,
					onmessage: null,
					onclose: null,
					onerror: null,
					send() {},
					close() {},
				}) satisfies WebSocketLike,
		),
		setBadgeCount: badgeSpy,
		notify: notifySpy,
		closeNotification: closeNotifSpy,
		onConfigChange: (cb) => {
			configListeners.add(cb);
			return () => configListeners.delete(cb);
		},
		onNavigate: (cb) => {
			navListeners.add(cb);
			return () => navListeners.delete(cb);
		},
		onToggleWorkspace: (cb) => {
			toggleListeners.add(cb);
			return () => toggleListeners.delete(cb);
		},
		...overrides,
	};

	return {
		bridge,
		emitConfig: (next) => {
			current = next;
			for (const fn of configListeners) fn(next);
		},
		emitNavigate: (route) => {
			for (const fn of navListeners) fn(route);
		},
		emitToggle: () => {
			for (const fn of toggleListeners) fn();
		},
		signOutSpy,
		startPairingSpy,
		cancelPairingSpy,
		badgeSpy,
		notifySpy,
		closeNotifSpy,
	};
}

function DesktopHarness({
	initialPath,
	fetchImpl,
	bridge,
	initialConfig,
}: {
	initialPath: string;
	fetchImpl: typeof fetch;
	bridge: PikaDesktopBridge;
	initialConfig: DesktopConfig;
}) {
	const [config, setConfig] = useState<DesktopConfig>(initialConfig);
	const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }));
	const api = new PikaApi(config.basePath, fetchImpl, false, config.origin, true);
	const desktop: DesktopState = {
		bridge,
		config,
		loading: false,
		setConfig,
		markUnpaired: () => setConfig((prev) => ({ ...prev, paired: false })),
	};
	return (
		<AppProviders api={api} queryClient={queryClient} desktop={desktop}>
			<MemoryRouter initialEntries={[initialPath]}>
				<AppRoutes />
				<LocationProbe />
			</MemoryRouter>
		</AppProviders>
	);
}

afterEach(() => {
	cleanup();
	delete (window as { electronAPI?: PikaDesktopBridge }).electronAPI;
	document.querySelectorAll('meta[name="pika-storage-base"], meta[name="pika-api-base"]').forEach((node) => node.remove());
	localStorage.clear();
	sessionStorage.clear();
});

describe("window.electronAPI desktop integration & Dashboard ⇄ Deck workspace", () => {
	it("uses explicit origin and omits credentials on PikaApi in desktop mode and resolves nodeSocketUrl against origin", async () => {
		const seen: Array<{ url: string; credentials: RequestCredentials | undefined }> = [];
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			seen.push({ url: String(input), credentials: init?.credentials });
			return new Response(JSON.stringify({ ok: true }));
		}) as typeof fetch;

		const api = new PikaApi("/u/alice", fetchImpl, false, "https://pika.example.com", true);
		await api.health();
		expect(seen[0]).toEqual({ url: "https://pika.example.com/u/alice/api/health", credentials: "omit" });
		await api.forPublic().session("s1");
		expect(seen[1]).toEqual({ url: "https://pika.example.com/u/alice/api/public/v1/sessions/s1", credentials: "omit" });
		expect(nodeSocketUrl("/u/alice/api/v1/node/connect", { href: "https://pika.example.com" })).toBe(
			"wss://pika.example.com/u/alice/api/v1/node/connect",
		);
	});

	it("renders DesktopPairing when unpaired, shows persistenceRefused warning, submits origin, and handles Cancel", async () => {
		const initial: DesktopConfig = {
			origin: "https://pika.example.com",
			basePath: "/u/alice",
			paired: false,
			persistenceRefused: true,
			storageWarning: "OS keychain unavailable; pairing is in-memory only.",
		};
		const { bridge, startPairingSpy, cancelPairingSpy } = makeBridge(initial);
		window.electronAPI = bridge;

		let resolvePair!: (v: { ok: boolean; config: DesktopConfig }) => void;
		startPairingSpy.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolvePair = resolve;
				}),
		);

		const server = createFakeServer({ features: ["nodes", "relay"] });
		render(<DesktopHarness initialPath="/" fetchImpl={server.fetch} bridge={bridge} initialConfig={initial} />);

		expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();
		expect(screen.getByText("OS keychain unavailable; pairing is in-memory only.")).toBeTruthy();

		const input = screen.getByLabelText("Server URL") as HTMLInputElement;
		expect(input.value).toBe("https://pika.example.com/u/alice");
		fireEvent.change(input, { target: { value: "https://other.example.com/" } });
		fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }));

		await waitFor(() => expect(startPairingSpy).toHaveBeenCalledWith("https://other.example.com/"));
		const cancel = await screen.findByRole("button", { name: "Cancel" });
		fireEvent.click(cancel);
		await waitFor(() => expect(cancelPairingSpy).toHaveBeenCalledTimes(1));
		expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
		resolvePair({ ok: true, config: { origin: "https://other.example.com", basePath: "/", paired: true } });
	});

	it("skips startPairing and enters /deck when setServerUrl reports paired: true, and calls startPairing when paired: false", async () => {
		const initial: DesktopConfig = { origin: "", basePath: "/", paired: false };

		// 1. AuthMode::None (setServerUrl returns paired: true) -> skip startPairing and navigate to /deck.
		const noAuthSetUrl = vi.fn(async (url: string) => ({
			ok: true,
			config: { origin: url, basePath: "/", paired: true },
		}));
		const noAuth = makeBridge(initial, { setServerUrl: noAuthSetUrl });
		window.electronAPI = noAuth.bridge;

		const server = createFakeServer({ features: ["nodes", "relay"] });
		const view1 = render(<DesktopHarness initialPath="/" fetchImpl={server.fetch} bridge={noAuth.bridge} initialConfig={initial} />);
		expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();

		fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://noauth.example.com" } });
		fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }));

		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/workspace"), firstRender);
		expect(noAuthSetUrl).toHaveBeenCalledWith("https://noauth.example.com");
		expect(noAuth.startPairingSpy).not.toHaveBeenCalled();
		view1.unmount();

		// 2. Auth enabled (setServerUrl returns paired: false) -> proceed to startPairing.
		const authSetUrl = vi.fn(async (url: string) => ({
			ok: true,
			config: { origin: url, basePath: "/", paired: false },
		}));
		const withAuth = makeBridge(initial, { setServerUrl: authSetUrl });
		window.electronAPI = withAuth.bridge;

		render(<DesktopHarness initialPath="/" fetchImpl={server.fetch} bridge={withAuth.bridge} initialConfig={initial} />);
		expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();

		fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://auth.example.com" } });
		fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }));

		await waitFor(() => expect(withAuth.startPairingSpy).toHaveBeenCalledWith("https://auth.example.com"));
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/workspace"), firstRender);
		expect(authSetUrl).toHaveBeenCalledWith("https://auth.example.com");
	});

	it("redirects / -> /deck in Electron, supports darwin hiddenInset drag bar, toggles Dashboard ⇄ Deck, and routes /workspace/active & /workspace/chatrooms", async () => {
		const initial: DesktopConfig = { origin: "https://pika.example.com", basePath: "/", paired: true };
		const { bridge, signOutSpy } = makeBridge(initial);
		window.electronAPI = bridge;

		const server = createFakeServer({ features: ["nodes", "relay"], password: "secret" });
		server.state.authenticated = true;
		render(<DesktopHarness initialPath="/" fetchImpl={server.fetch} bridge={bridge} initialConfig={initial} />);

		// Default route `/` lands in Workspace mode in Electron.
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/workspace"), firstRender);
		const deckBar = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-workspace-bar]");
			if (!el) throw new Error("no deck bar");
			return el;
		}, firstRender);
		expect(deckBar.hasAttribute("data-electron-drag")).toBe(true);
		expect(document.querySelector("[data-activity-rail] [data-rail-drag][data-electron-drag]")).not.toBeNull();

		// Switch between embedded Pika Archive (Active fleet) and Chatrooms inside Workspace v2.
		fireEvent.click(document.querySelector("[data-rail-domain='pika']")!);
		await waitFor(() => expect(document.querySelector("[data-pika-archive-sidebar]")).not.toBeNull());
		fireEvent.click(document.querySelector("[data-pika-section='active']")!);
		await waitFor(() => expect(document.querySelector("[data-workspace-subview='active']")).not.toBeNull());

		fireEvent.click(document.querySelector("[data-rail-domain='chatrooms']")!);
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/workspace/chatrooms"));
		expect(document.querySelector("[data-workspace-subview='chatrooms']")).not.toBeNull();
		// When no left sidebar is shown on macOS, WorkspaceTopStrip lifts into the seamless shell titlebar above .ws-inset-sheet so traffic lights never overlap the sheet.
		const chatroomsBar = document.querySelector<HTMLElement>("[data-workspace-bar]")!;
		expect(chatroomsBar.getAttribute("data-shell-titlebar")).toBe("true");
		expect(chatroomsBar.className).toContain("pl-7");
		expect(chatroomsBar.closest(".ws-inset-sheet")).toBeNull();

		// Toggle Workspace -> Dashboard via ⌘⇧D shortcut.
		fireEvent.keyDown(window, { key: "D", code: "KeyD", metaKey: true, shiftKey: true });
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/sessions"));
		const signBand = document.querySelector<HTMLElement>("[data-sign-band]")!;
		expect(signBand.className).toContain("pl-[84px]");
		expect(signBand.hasAttribute("data-electron-drag")).toBe(true);

		// Toggle Dashboard -> Workspace via ⌘⇧D shortcut, returning to last visited Workspace route (`/workspace/chatrooms`).
		fireEvent.keyDown(window, { key: "D", code: "KeyD", metaKey: true, shiftKey: true });
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/workspace/chatrooms"));

		// Sign out in Electron lives in the Activity Rail settings/app menu and delegates to bridge.signOut().
		fireEvent.click(document.querySelector("[data-app-menu-open]")!);
		const signOutItem = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-sign-out]");
			if (!el) throw new Error("sign-out menu item not open");
			return el;
		});
		fireEvent.click(signOutItem);
		expect(signOutSpy).toHaveBeenCalledTimes(1);
	});

	it("returns to DesktopPairing on 401 without showing the password login form", async () => {
		const initial: DesktopConfig = { origin: "https://pika.example.com", basePath: "/", paired: true };
		const { bridge } = makeBridge(initial);
		window.electronAPI = bridge;

		const base = createFakeServer({ features: ["nodes"], password: "secret" });
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).includes("/api/v1/")) return new Response("", { status: 401 });
			return base.fetch(input, init);
		}) as typeof fetch;

		render(<DesktopHarness initialPath="/sessions" fetchImpl={fetchImpl} bridge={bridge} initialConfig={initial} />);
		expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();
		expect(screen.queryByLabelText("Password")).toBeNull();
	});

	it("toggles via native menu events (onNavigate & onToggleWorkspace)", async () => {
		const initial: DesktopConfig = { origin: "https://pika.example.com", basePath: "/", paired: true };
		const { bridge, emitNavigate, emitToggle } = makeBridge(initial);
		window.electronAPI = bridge;
		const server = createFakeServer({ features: ["nodes", "relay"] });

		render(<DesktopHarness initialPath="/workspace" fetchImpl={server.fetch} bridge={bridge} initialConfig={initial} />);
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/workspace"));

		act(() => emitToggle());
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/sessions"));

		act(() => emitNavigate("/statistics"));
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/statistics"));
	});

	it("syncs pika-api-base meta on runtime pairing and clears it on sign-out under app://pika", async () => {
		const originalLocation = window.location;
		const appLocation = Object.create(Object.getPrototypeOf(originalLocation) as object);
		Object.defineProperties(appLocation, {
			protocol: { get: () => "app:", configurable: true },
			origin: { get: () => "app://pika", configurable: true },
			href: { get: () => `app://pika${originalLocation.pathname}${originalLocation.search}${originalLocation.hash}`, configurable: true },
			pathname: { get: () => originalLocation.pathname, configurable: true },
			search: { get: () => originalLocation.search, configurable: true },
			hash: { get: () => originalLocation.hash, configurable: true },
			assign: { value: originalLocation.assign.bind(originalLocation) },
			replace: { value: originalLocation.replace.bind(originalLocation) },
			reload: { value: originalLocation.reload.bind(originalLocation) },
		});
		Object.defineProperty(window, "location", {
			configurable: true,
			value: appLocation,
		});
		try {
			const unpaired: DesktopConfig = { origin: "", basePath: "/", paired: false };
			const { bridge, emitConfig, startPairingSpy } = makeBridge(unpaired);
			startPairingSpy.mockImplementationOnce(async () => {
				const paired: DesktopConfig = { origin: "https://hub.example.com", basePath: "/u/alice", paired: true };
				emitConfig(paired);
				return { ok: true, config: paired };
			});
			window.electronAPI = bridge;

			const server = createFakeServer({ features: ["nodes", "relay"] });
			const origFetch = globalThis.fetch;
			vi.stubGlobal("fetch", server.fetch);
			try {
				render(<App base="/" initialDesktopConfig={unpaired} />);
				expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();
				expect(classifyImageSrc("https://hub.example.com/u/alice/api/v1/img.png").kind).toBe("external");

				fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://hub.example.com/u/alice" } });
				fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }));

				await waitFor(() => expect(document.querySelector("[data-workspace-bar]")).not.toBeNull(), firstRender);
				expect(document.querySelector('meta[name="pika-api-base"]')?.getAttribute("content")).toBe("https://hub.example.com/u/alice");
				expect(classifyImageSrc("https://hub.example.com/u/alice/api/v1/img.png")).toEqual({
					kind: "allowed",
					src: "https://hub.example.com/u/alice/api/v1/img.png",
				});
				expect(classifyImageSrc("/api/v1/sessions/s1/images/0")).toEqual({
					kind: "allowed",
					src: "https://hub.example.com/api/v1/sessions/s1/images/0",
				});

				// Sign out clears pika-api-base (from the Activity Rail app menu).
				fireEvent.click(document.querySelector("[data-app-menu-open]")!);
				const signOutBtn = await waitFor(() => {
					const el = document.querySelector<HTMLElement>("[data-sign-out]");
					if (!el) throw new Error("sign-out menu item not open");
					return el;
				});
				fireEvent.click(signOutBtn);
				await waitFor(() => expect(screen.getByRole("heading", { name: "Connect to pika" })).toBeTruthy());
				expect(document.querySelector('meta[name="pika-api-base"]')).toBeNull();
				expect(classifyImageSrc("https://hub.example.com/u/alice/api/v1/img.png").kind).toBe("external");
			} finally {
				vi.stubGlobal("fetch", origFetch);
				window.history.replaceState(null, "", "/");
			}
		} finally {
			Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
		}
	});

	it("blocks ⌘⇧D behind [aria-modal='true'] and on /docs, disables canSwitch on /public, routes /workspace/active rooms to /workspace/chatrooms, and re-ensures NodesClient on configKey change", async () => {
		const initial: DesktopConfig = { origin: "https://pika.example.com", basePath: "/", paired: true };
		const { bridge, emitConfig } = makeBridge(initial);
		window.electronAPI = bridge;

		const server = createFakeServer({
			features: ["nodes", "relay"],
			relayEvents: [
				{
					id: "ev-room",
					at: new Date().toISOString(),
					from: { kind: "web" },
					to: { sessionId: "#general", title: "#general" },
					room: "general",
					text: "Hello room",
					urgent: false,
					hops: 0,
					status: "delivered",
				},
			],
		});

		// 1. /docs ignores ⌘⇧D even when modal or Electron is active.
		const docsView = render(<DesktopHarness initialPath="/docs" fetchImpl={server.fetch} bridge={bridge} initialConfig={initial} />);
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/docs"));
		fireEvent.keyDown(window, { key: "D", code: "KeyD", metaKey: true, shiftKey: true });
		expect(screen.getByTestId("loc").textContent).toBe("/docs");
		docsView.unmount();

		// 2. /public disables canSwitch even after nodesFeature=true was observed on / in the same mounted WorkspaceModeBridge.
		const browserServer = createFakeServer({ features: ["nodes", "relay"] });
		delete (window as { electronAPI?: PikaDesktopBridge }).electronAPI;
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const api = new PikaApi("/", browserServer.fetch);
		function BrowserPublicSwitchHarness() {
			return (
				<AppProviders api={api} queryClient={qc}>
					<MemoryRouter initialEntries={["/"]}>
						<AppRoutes />
						<LocationProbe />
						<Link to="/public">Go Public</Link>
					</MemoryRouter>
				</AppProviders>
			);
		}
		const pubView = render(<BrowserPublicSwitchHarness />);
		await waitFor(() => expect(document.querySelector("[data-workspace-toggle]")).not.toBeNull());
		fireEvent.click(screen.getByRole("link", { name: "Go Public" }));
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/public"));
		expect(document.querySelector("[data-workspace-toggle]")).toBeNull();
		fireEvent.keyDown(window, { key: "D", code: "KeyD", metaKey: true, shiftKey: true });
		expect(screen.getByTestId("loc").textContent).toBe("/public");
		pubView.unmount();

		// 3. Inside /workspace/active, EventItem room links point to /workspace/chatrooms/general, and [aria-modal="true"] blocks ⌘⇧D.
		window.electronAPI = bridge;
		const activeView = render(<DesktopHarness initialPath="/workspace/active" fetchImpl={server.fetch} bridge={bridge} initialConfig={initial} />);
		const roomLink = await waitFor(() => {
			const el = document.querySelector<HTMLAnchorElement>("[data-relay-event='ev-room'] a[data-target]");
			if (!el) throw new Error("room link not rendered yet");
			return el;
		}, firstRender);
		expect(roomLink.getAttribute("href")).toBe("/workspace/chatrooms/general");

		const modal = document.createElement("div");
		modal.setAttribute("aria-modal", "true");
		document.body.appendChild(modal);
		try {
			fireEvent.keyDown(window, { key: "D", code: "KeyD", metaKey: true, shiftKey: true });
			expect(screen.getByTestId("loc").textContent).toBe("/workspace/active");
		} finally {
			modal.remove();
		}
		activeView.unmount();

		// 4. Changing configKey (origin/basePath) while Deck stays mounted re-ensures a fresh NodesClient.
		const createdUrls: string[] = [];
		function ConfigKeyDeckHarness() {
			const [cfg, setCfg] = useState<DesktopConfig>(initial);
			const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
			const nextApi = new PikaApi(cfg.basePath, server.fetch, false, cfg.origin, true);
			const desktopState: DesktopState = {
				bridge,
				config: cfg,
				loading: false,
				setConfig: setCfg,
				markUnpaired: () => {},
			};
			const [factory] = useState(() => (opts: { socketUrl: string; label: string }) => {
				createdUrls.push(opts.socketUrl);
				return new NodesClient({
					...opts,
					store: new MemoryKeyStore(),
					socket: {
						create: () =>
							({
								readyState: 1,
								onopen: null,
								onmessage: null,
								onclose: null,
								onerror: null,
								send() {},
								close() {},
							}) satisfies WebSocketLike,
					},
				});
			});
			return (
				<AppProviders api={nextApi} queryClient={queryClient} desktop={desktopState}>
					<NodesClientFactory.Provider value={factory}>
						<button type="button" onClick={() => setCfg({ origin: "https://other.example.com", basePath: "/u/bob", paired: true })}>
							Switch Origin
						</button>
						<MemoryRouter initialEntries={["/workspace"]}>
							<AppRoutes />
						</MemoryRouter>
					</NodesClientFactory.Provider>
				</AppProviders>
			);
		}
		render(<ConfigKeyDeckHarness />);
		await waitFor(() => expect(createdUrls).toEqual(["wss://pika.example.com/api/v1/node/connect?v=2"]));
		fireEvent.click(screen.getByRole("button", { name: "Switch Origin" }));
		await waitFor(() =>
			expect(createdUrls).toEqual([
				"wss://pika.example.com/api/v1/node/connect?v=2",
				"wss://other.example.com/u/bob/api/v1/node/connect?v=2",
			]),
		);
		void emitConfig;
	});

	it("renders /deck without hanging when onConfigChange fires before setServerUrl or startPairing resolves while AuthGate fetches are in-flight", async () => {
		const unpaired: DesktopConfig = { origin: "", basePath: "/", paired: false };
		const server = createFakeServer({ features: ["nodes", "relay"] });
		const delayedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			await new Promise((resolve) => setTimeout(resolve, 10));
			return server.fetch(input, init);
		}) as typeof fetch;

		const origFetch = globalThis.fetch;
		vi.stubGlobal("fetch", delayedFetch);
		try {
			// 1. setServerUrl (AuthMode::None) emits onConfigChange(paired) before returning + 1 ms IPC delay.
			const pairedNoAuth: DesktopConfig = { origin: "https://noauth-race.example.com", basePath: "/", paired: true };
			const raceA = makeBridge(unpaired);
			raceA.bridge.setServerUrl = vi.fn(async () => {
				raceA.emitConfig(pairedNoAuth);
				await new Promise((resolve) => setTimeout(resolve, 1));
				return { ok: true, config: pairedNoAuth };
			});
			window.electronAPI = raceA.bridge;

			const viewA = render(<App base="/" initialDesktopConfig={unpaired} />);
			expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();
			fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://noauth-race.example.com" } });
			fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }));

			await waitFor(() => expect(document.querySelector("[data-workspace-bar]")).not.toBeNull(), firstRender);
			expect(raceA.startPairingSpy).not.toHaveBeenCalled();
			viewA.unmount();
			window.history.replaceState(null, "", "/");

			// 2. startPairing emits onConfigChange(paired) before returning + 5 ms IPC delay.
			const pairedAuth: DesktopConfig = { origin: "https://auth-race.example.com", basePath: "/", paired: true };
			const raceB = makeBridge(unpaired);
			raceB.bridge.setServerUrl = vi.fn(async (url: string) => {
				const cfg: DesktopConfig = { origin: url, basePath: "/", paired: false };
				raceB.emitConfig(cfg);
				await new Promise((resolve) => setTimeout(resolve, 1));
				return { ok: true, config: cfg };
			});
			raceB.startPairingSpy.mockImplementationOnce(async () => {
				raceB.emitConfig(pairedAuth);
				await new Promise((resolve) => setTimeout(resolve, 5));
				return { ok: true, config: pairedAuth };
			});
			window.electronAPI = raceB.bridge;

			const viewB = render(<App base="/" initialDesktopConfig={unpaired} />);
			expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();
			fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://auth-race.example.com" } });
			fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }));

			await waitFor(() => expect(raceB.startPairingSpy).toHaveBeenCalledWith("https://auth-race.example.com"));
			await waitFor(() => expect(document.querySelector("[data-workspace-bar]")).not.toBeNull(), firstRender);
			viewB.unmount();
		} finally {
			vi.stubGlobal("fetch", origFetch);
			window.history.replaceState(null, "", "/");
		}
	});

	it("does not call startPairing when Cancel is clicked while setServerUrl is pending", async () => {
		const initial: DesktopConfig = { origin: "", basePath: "/", paired: false };
		let resolveSetUrl!: (v: { ok: boolean; config?: DesktopConfig }) => void;
		const setServerUrl = vi.fn(
			() =>
				new Promise<{ ok: boolean; config?: DesktopConfig }>((resolve) => {
					resolveSetUrl = resolve;
				}),
		);
		const { bridge, startPairingSpy, cancelPairingSpy } = makeBridge(initial, { setServerUrl });
		window.electronAPI = bridge;

		const server = createFakeServer({ features: ["nodes", "relay"] });
		render(<DesktopHarness initialPath="/" fetchImpl={server.fetch} bridge={bridge} initialConfig={initial} />);

		expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();
		fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://slow-auth.example.com" } });
		fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }));

		await waitFor(() => expect(setServerUrl).toHaveBeenCalledWith("https://slow-auth.example.com"));
		fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(cancelPairingSpy).toHaveBeenCalledTimes(1));
		expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();

		await act(async () => {
			resolveSetUrl({ ok: true, config: { origin: "https://slow-auth.example.com", basePath: "/", paired: false } });
			await Promise.resolve();
		});

		expect(startPairingSpy).not.toHaveBeenCalled();
		expect(screen.getByRole("heading", { name: "Connect to pika" })).toBeTruthy();
	});

	it("keeps /deck mounted and skips startPairing when concurrent onConfigChange pairs before pending setServerUrl settles", async () => {
		const unpaired: DesktopConfig = { origin: "", basePath: "/", paired: false };
		let resolveSetUrl!: (v: { ok: boolean; config?: DesktopConfig }) => void;
		const setServerUrl = vi.fn(
			() =>
				new Promise<{ ok: boolean; config?: DesktopConfig }>((resolve) => {
					resolveSetUrl = resolve;
				}),
		);
		const { bridge, emitConfig, startPairingSpy } = makeBridge(unpaired, { setServerUrl });
		window.electronAPI = bridge;

		const server = createFakeServer({ features: ["nodes", "relay"] });
		const origFetch = globalThis.fetch;
		vi.stubGlobal("fetch", server.fetch);
		try {
			render(<App base="/" initialDesktopConfig={unpaired} />);
			expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();

			fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "https://slow-auth.example.com" } });
			fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }));
			await waitFor(() => expect(setServerUrl).toHaveBeenCalledWith("https://slow-auth.example.com"));

			act(() => {
				emitConfig({ origin: "https://already-paired.example.com", basePath: "/", paired: true });
			});
			await waitFor(() => expect(document.querySelector("[data-workspace-bar]")).not.toBeNull(), firstRender);

			await act(async () => {
				resolveSetUrl({ ok: true, config: { origin: "https://slow-auth.example.com", basePath: "/", paired: false } });
				await Promise.resolve();
			});

			expect(document.querySelector("[data-workspace-bar]")).not.toBeNull();
			expect(startPairingSpy).not.toHaveBeenCalled();
		} finally {
			vi.stubGlobal("fetch", origFetch);
			window.history.replaceState(null, "", "/");
		}
	});
});
