import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { Link, MemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App, AppProviders, AppRoutes } from "../src/App";
import { PikaApi } from "../src/lib/api";
import type { DesktopConfig, DesktopState, PikaDesktopBridge } from "../src/lib/desktop";
import { classifyImageSrc } from "../src/lib/safe-image";
import { NodesClient } from "../src/nodes/client";
import type { AttentionItem } from "../src/nodes/contract";
import { MemoryKeyStore } from "../src/nodes/identity";
import { NodesClientFactory } from "../src/nodes/runtime";
import { nodeSocketUrl, type WebSocketLike } from "../src/nodes/socket";
import { RAIL_KEY } from "../src/nodes/workspace/AgentRail";
import { nodeCrypto } from "./support/fakeNode";
import { firstRender, preloadWorkspace, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { createDeferred, jsonResponse } from "./support/workspace";
import { LocationProbe } from "./support/workspaceMount";

const PAIRED: DesktopConfig = { origin: "https://pika.example.com", basePath: "/", paired: true };
const UNPAIRED: DesktopConfig = { origin: "", basePath: "/", paired: false };
const noopWs = (): WebSocketLike =>
	({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }) satisfies WebSocketLike;
const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const loc = () => screen.getByTestId("loc").textContent;
const waitLoc = (path: string, opts?: Parameters<typeof waitFor>[1]) => waitFor(() => expect(loc()).toBe(path), opts);
const waitEl = <T extends Element = HTMLElement>(sel: string, opts?: Parameters<typeof waitFor>[1]) =>
	waitFor(() => {
		const el = q<T>(sel);
		if (!el) throw new Error(`${sel} missing`);
		return el;
	}, opts);
const pressDeckToggle = () => fireEvent.keyDown(window, { key: "D", code: "KeyD", metaKey: true, shiftKey: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fakeFetch = (features = ["nodes", "relay"]) => createFakeServer({ features }).fetch;

function makeBridge(initial: DesktopConfig, overrides: Partial<PikaDesktopBridge> = {}) {
	const emitter = <T,>() => {
		const fns = new Set<(v: T) => void>();
		return {
			on: (cb: (v: T) => void) => (
				fns.add(cb),
				() => {
					fns.delete(cb);
				}
			),
			emit: (v: T) => {
				for (const fn of fns) fn(v);
			},
		};
	};
	const [cfg, nav, toggle] = [emitter<DesktopConfig>(), emitter<string>(), emitter<void>()];
	let cur = initial;
	const signOutSpy = vi.fn(async () => ((cur = { ...cur, paired: false }), cfg.emit(cur), cur));
	const startPairingSpy = vi.fn(
		async (url?: string) => (url && (cur = { ...cur, origin: url }), { ok: true as const, config: { ...cur, paired: true } }),
	);
	const cancelPairingSpy = vi.fn(async () => {});
	const bridge: PikaDesktopBridge = {
		platform: "darwin",
		getConfig: async () => cur,
		setServerUrl: async (url) => ({ ok: true, config: { ...cur, origin: url } }),
		startPairing: startPairingSpy,
		cancelPairing: cancelPairingSpy,
		signOut: signOutSpy,
		openExternal: vi.fn(async () => {}),
		createWebSocket: vi.fn(() => noopWs()),
		setBadgeCount: vi.fn(),
		notify: vi.fn(),
		closeNotification: vi.fn(),
		onConfigChange: cfg.on,
		onNavigate: nav.on,
		onToggleWorkspace: toggle.on,
		...overrides,
	};
	return {
		bridge,
		emitConfig: (next: DesktopConfig) => ((cur = next), cfg.emit(next)),
		emitNavigate: nav.emit,
		emitToggle: () => toggle.emit(undefined),
		signOutSpy,
		startPairingSpy,
		cancelPairingSpy,
	};
}

type HarnessProps = {
	initialPath: string;
	fetchImpl: typeof fetch;
	bridge: PikaDesktopBridge;
	initialConfig: DesktopConfig;
	factory?: (opts: { socketUrl: string; label: string }) => NodesClient;
	onSetter?: (set: (next: DesktopConfig) => void) => void;
};

function DesktopHarness({ initialPath, fetchImpl, bridge, initialConfig, factory, onSetter }: HarnessProps) {
	const [config, setConfig] = useState(initialConfig);
	onSetter?.(setConfig);
	const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }));
	const api = new PikaApi(config.basePath, fetchImpl, false, config.origin, true);
	const desktop: DesktopState = {
		bridge,
		config,
		loading: false,
		setConfig,
		markUnpaired: () => setConfig((p) => ({ ...p, paired: false })),
	};
	const router = (
		<MemoryRouter initialEntries={[initialPath]}>
			<AppRoutes />
			<LocationProbe />
		</MemoryRouter>
	);
	return (
		<AppProviders api={api} queryClient={queryClient} desktop={desktop}>
			{factory ? <NodesClientFactory.Provider value={factory}>{router}</NodesClientFactory.Provider> : router}
		</AppProviders>
	);
}

const mountDesktop = (
	bridge: PikaDesktopBridge,
	initialConfig: DesktopConfig,
	initialPath = "/",
	fetchImpl = fakeFetch(),
	extra?: Pick<HarnessProps, "factory" | "onSetter">,
) => ((window.electronAPI = bridge), render(<DesktopHarness {...{ initialPath, fetchImpl, bridge, initialConfig, ...extra }} />));

async function submitPairing(url: string) {
	expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();
	fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: url } });
	fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }));
}

async function clickCancel(cancelSpy: ReturnType<typeof vi.fn>) {
	fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
	await waitFor(() => expect(cancelSpy).toHaveBeenCalledTimes(1));
	expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
}

async function clickSignOut() {
	fireEvent.click(q("[data-app-menu-open]")!);
	fireEvent.click(await waitEl("[data-sign-out]"));
}

async function withStubbedFetch(fetchImpl: typeof fetch, run: () => Promise<void>) {
	const orig = globalThis.fetch;
	vi.stubGlobal("fetch", fetchImpl);
	try {
		await run();
	} finally {
		vi.stubGlobal("fetch", orig);
		window.history.replaceState(null, "", "/");
	}
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	delete (window as { electronAPI?: PikaDesktopBridge }).electronAPI;
	document.querySelectorAll('meta[name="pika-storage-base"], meta[name="pika-api-base"]').forEach((n) => n.remove());
	localStorage.clear();
	sessionStorage.clear();
});

describe("window.electronAPI desktop integration & Dashboard ⇄ Deck workspace", () => {
	beforeAll(preloadWorkspace, 60_000);

	it("uses explicit origin and omits credentials on PikaApi in desktop mode and resolves nodeSocketUrl against origin", async () => {
		const seen: Array<{ url: string; credentials: RequestCredentials | undefined }> = [];
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => (
			seen.push({ url: String(input), credentials: init?.credentials }), jsonResponse({ ok: true })
		)) as typeof fetch;
		const api = new PikaApi("/u/alice", fetchImpl, false, "https://pika.example.com", true);
		await api.health();
		await api.forPublic().session("s1");
		expect(seen).toEqual([
			{ url: "https://pika.example.com/u/alice/api/health", credentials: "omit" },
			{ url: "https://pika.example.com/u/alice/api/public/sessions/s1", credentials: "omit" },
		]);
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
		const pair = createDeferred<{ ok: true; config: DesktopConfig }>();
		startPairingSpy.mockImplementationOnce(() => pair.promise);
		mountDesktop(bridge, initial);
		expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();
		expect(screen.getByText(initial.storageWarning!)).toBeTruthy();
		expect((screen.getByLabelText("Server URL") as HTMLInputElement).value).toBe("https://pika.example.com/u/alice");
		await submitPairing("https://other.example.com/");
		await waitFor(() => expect(startPairingSpy).toHaveBeenCalledWith("https://other.example.com/"));
		await clickCancel(cancelPairingSpy);
		pair.resolve({ ok: true, config: { origin: "https://other.example.com", basePath: "/", paired: true } });
	});

	it.each([
		{
			label: "skips startPairing and enters /deck when setServerUrl reports paired: true",
			url: "https://noauth.example.com",
			paired: true,
		},
		{ label: "calls startPairing when setServerUrl reports paired: false", url: "https://auth.example.com", paired: false },
	])("$label", async ({ url, paired }) => {
		const setServerUrl = vi.fn(async (u: string) => ({ ok: true, config: { origin: u, basePath: "/", paired } }));
		const { bridge, startPairingSpy } = makeBridge(UNPAIRED, { setServerUrl });
		mountDesktop(bridge, UNPAIRED);
		await submitPairing(url);
		if (!paired) await waitFor(() => expect(startPairingSpy).toHaveBeenCalledWith(url));
		await waitLoc("/workspace", firstRender);
		if (paired) expect(startPairingSpy).not.toHaveBeenCalled();
		expect(setServerUrl).toHaveBeenCalledWith(url);
	});

	it("redirects / -> /deck in Electron, supports darwin hiddenInset drag bar, toggles Dashboard ⇄ Deck, and routes /workspace/active & /workspace/chatrooms", async () => {
		const { bridge, signOutSpy } = makeBridge(PAIRED);
		const server = createFakeServer({ features: ["nodes", "relay"], password: "secret" });
		server.state.authenticated = true;
		mountDesktop(bridge, PAIRED, "/", server.fetch);
		await waitLoc("/workspace", firstRender);
		expect([
			(await waitEl("[data-workspace-bar]", firstRender)).hasAttribute("data-electron-drag"),
			Boolean(q("[data-activity-rail] [data-rail-drag][data-electron-drag]")),
		]).toEqual([true, true]);

		fireEvent.click(q("[data-rail-domain='pika']")!);
		await waitEl("[data-pika-archive-sidebar]");
		expect(q("[data-pika-section='active']")).toBeNull();

		fireEvent.click(q("[data-rail-domain='fleet']")!);
		await waitEl("[data-fleet-canvas]");
		expect(q("[data-workspace-subview='active']")).not.toBeNull();
		expect(q("[data-rail-domain='chatrooms']")).toBeNull();

		fireEvent.click(await screen.findByRole("link", { name: /Chatrooms/i }, firstRender));
		await waitLoc("/workspace/chatrooms", firstRender);
		const chatroomsSidebarHeader = await waitEl("[data-chatrooms-header]", firstRender);
		const chatroomsBar = q("[data-imessage-header]")!;
		expect([
			Boolean(q("[data-workspace-subview='chatrooms']")),
			Boolean(q("[data-workspace-bar]")),
			chatroomsSidebarHeader.closest(".ws-inset-sheet"),
			chatroomsBar.getAttribute("data-shell-titlebar"),
		]).toEqual([true, false, null, null]);
		// With the sidebar hidden, Chatrooms' own bar sits under the window buttons.
		fireEvent.click(q("[data-toggle-rail]")!);
		expect([
			q("[data-activity-rail]"),
			chatroomsBar.getAttribute("data-shell-titlebar"),
			chatroomsBar.className.includes("pl-[84px]"),
		]).toEqual([null, "true", true]);
		fireEvent.click(q("[data-toggle-rail]")!);

		pressDeckToggle();
		await waitLoc("/sessions", firstRender);
		const signBand = q("[data-sign-band]")!;
		expect(signBand.className).toContain("pl-[84px]");
		expect(signBand.hasAttribute("data-electron-drag")).toBe(true);

		pressDeckToggle();
		await waitLoc("/workspace/chatrooms");
		await clickSignOut();
		expect(signOutSpy).toHaveBeenCalledTimes(1);
	});

	it("returns to DesktopPairing on 401 without showing the password login form", async () => {
		const { bridge } = makeBridge(PAIRED);
		const base = createFakeServer({ features: ["nodes"], password: "secret" });
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) =>
			String(input).includes("/api/v1/") ? new Response("", { status: 401 }) : base.fetch(input, init)) as typeof fetch;
		mountDesktop(bridge, PAIRED, "/sessions", fetchImpl);
		expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();
		expect(screen.queryByLabelText("Password")).toBeNull();
	});

	it("toggles via native menu events (onNavigate & onToggleWorkspace)", async () => {
		const { bridge, emitNavigate, emitToggle } = makeBridge(PAIRED);
		mountDesktop(bridge, PAIRED, "/workspace");
		await waitLoc("/workspace", firstRender);
		act(() => emitToggle());
		await waitLoc("/sessions", firstRender);
		act(() => emitNavigate("/statistics"));
		await waitLoc("/statistics", firstRender);
	});

	it.each(["project", "recents"])("reveals and focuses a hidden Needs you item from a desktop notification in %s", async (view) => {
		vi.stubGlobal("crypto", nodeCrypto);
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view }));
		const { bridge, emitNavigate } = makeBridge(PAIRED);
		const target = "question/6+&";
		const items = Array.from({ length: 6 }, (_, i): AttentionItem => {
			const itemId = i === 5 ? target : `question-${i}`;
			return {
				id: itemId,
				itemId,
				kind: "bot_question",
				source: "pika",
				state: "open",
				priority: "normal",
				attentionSeq: i + 1,
				projRev: 1,
				title: `Question ${i + 1}`,
				createdAt: i + 1,
				updatedAt: i + 1,
			};
		});
		const base = fakeFetch();
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) =>
			String(input).includes("/api/v1/attention?")
				? jsonResponse({ attentionSeq: items.length, items })
				: base(input, init)) as typeof fetch;
		mountDesktop(bridge, PAIRED, "/workspace", fetchImpl, {
			factory: (opts) => new NodesClient({ ...opts, store: new MemoryKeyStore(), socket: { create: noopWs } }),
		});
		await waitEl("[data-rail-needs-filter]", firstRender);
		if (view !== "recents") fireEvent.click(q("[data-needs-toggle]")!);
		await waitEl("[data-needs-more]", firstRender);
		const row = `[data-pinned-attention-row='${target}']`;
		expect(q(row)).toBeNull();
		if (view === "recents") {
			fireEvent.click(q("[data-section-toggle='needs']")!);
		} else {
			fireEvent.keyDown(q("[data-agent-list]")!, { key: "/", code: "Slash" });
			fireEvent.change(await waitEl("[data-agent-filter]"), { target: { value: "no match" } });
		}
		expect(q("[data-attention-item]")).toBeNull();

		const openNotification = async () => {
			act(() => emitNavigate(`/workspace?attention=${encodeURIComponent(target)}`));
			await waitEl(`[data-attention-inline-panel='${target}']`);
			await waitLoc("/workspace");
			expect(document.activeElement).toBe(q(row));
			expect(q(row)?.getAttribute("aria-expanded")).toBe("true");
		};
		await openNotification();
		fireEvent.click(q(row)!);
		expect(q("[data-attention-inline-panel]")).toBeNull();
		fireEvent.click(q("[data-rail-domain='pika']")!);
		await waitEl("[data-pika-archive-sidebar]");
		fireEvent.click(q("[data-toggle-rail]")!);
		act(() => emitNavigate("/settings"));
		await waitEl("[data-client-settings]");
		await openNotification();
		expect(q("[data-client-settings]")).toBeNull();
	});

	it("syncs pika-api-base meta on runtime pairing and clears it on sign-out under app://pika", async () => {
		const origLoc = window.location;
		const appLoc = Object.create(Object.getPrototypeOf(origLoc) as object, {
			protocol: { get: () => "app:", configurable: true },
			origin: { get: () => "app://pika", configurable: true },
			href: { get: () => `app://pika${origLoc.pathname}${origLoc.search}${origLoc.hash}`, configurable: true },
			...Object.fromEntries((["pathname", "search", "hash"] as const).map((k) => [k, { get: () => origLoc[k], configurable: true }])),
			...Object.fromEntries((["assign", "replace", "reload"] as const).map((k) => [k, { value: origLoc[k].bind(origLoc) }])),
		});
		Object.defineProperty(window, "location", { configurable: true, value: appLoc });
		try {
			const { bridge, emitConfig, startPairingSpy } = makeBridge(UNPAIRED);
			const paired: DesktopConfig = { origin: "https://hub.example.com", basePath: "/u/alice", paired: true };
			startPairingSpy.mockImplementationOnce(async () => (emitConfig(paired), { ok: true, config: paired }));
			window.electronAPI = bridge;
			await withStubbedFetch(fakeFetch(), async () => {
				render(<App base="/" initialDesktopConfig={UNPAIRED} />);
				const imgUrl = "https://hub.example.com/u/alice/api/v1/img.png";
				expect(await screen.findByRole("heading", { name: "Connect to pika" })).toBeTruthy();
				expect(classifyImageSrc(imgUrl).kind).toBe("external");
				await submitPairing("https://hub.example.com/u/alice");
				await waitEl("[data-workspace-bar]", firstRender);
				expect(q('meta[name="pika-api-base"]')?.getAttribute("content")).toBe("https://hub.example.com/u/alice");
				expect(classifyImageSrc(imgUrl)).toEqual({ kind: "allowed", src: imgUrl });
				expect(classifyImageSrc("/api/v1/sessions/s1/images/0")).toEqual({
					kind: "allowed",
					src: "https://hub.example.com/api/v1/sessions/s1/images/0",
				});
				await clickSignOut();
				await waitFor(() => expect(screen.getByRole("heading", { name: "Connect to pika" })).toBeTruthy());
				expect([q('meta[name="pika-api-base"]'), classifyImageSrc(imgUrl).kind]).toEqual([null, "external"]);
			});
		} finally {
			Object.defineProperty(window, "location", { configurable: true, value: origLoc });
		}
	});

	it("blocks ⌘⇧D behind [aria-modal='true'] and on /docs, disables canSwitch on /public, routes /workspace/active rooms to /workspace/chatrooms, and re-ensures NodesClient on configKey change", async () => {
		const { bridge } = makeBridge(PAIRED);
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
		const docsView = mountDesktop(bridge, PAIRED, "/docs", server.fetch);
		await waitLoc("/docs", firstRender);
		pressDeckToggle();
		expect(loc()).toBe("/docs");
		docsView.unmount();

		delete (window as { electronAPI?: PikaDesktopBridge }).electronAPI;
		const pubView = renderWithApi(
			<>
				<AppRoutes />
				<LocationProbe />
				<Link to="/public">Go Public</Link>
			</>,
			fakeFetch(),
			"/",
		);
		await waitEl("[data-workspace-toggle]", firstRender);
		fireEvent.click(screen.getByRole("link", { name: "Go Public" }));
		await waitLoc("/public", firstRender);
		expect(q("[data-workspace-toggle]")).toBeNull();
		pressDeckToggle();
		expect(loc()).toBe("/public");
		pubView.unmount();

		const activeView = mountDesktop(bridge, PAIRED, "/workspace/active", server.fetch);
		expect((await waitEl<HTMLAnchorElement>("[data-relay-event='ev-room'] a[data-target]", firstRender)).getAttribute("href")).toBe(
			"/workspace/chatrooms/general",
		);
		const modal = document.createElement("div");
		modal.setAttribute("aria-modal", "true");
		document.body.appendChild(modal);
		try {
			pressDeckToggle();
			expect(loc()).toBe("/workspace/active");
		} finally {
			modal.remove();
		}
		activeView.unmount();

		const createdUrls: string[] = [];
		let setCfg!: (next: DesktopConfig) => void;
		const factory = (opts: { socketUrl: string; label: string }) => (
			createdUrls.push(opts.socketUrl), new NodesClient({ ...opts, store: new MemoryKeyStore(), socket: { create: noopWs } })
		);
		mountDesktop(bridge, PAIRED, "/workspace", server.fetch, {
			factory,
			onSetter: (fn) => {
				setCfg = fn;
			},
		});
		await waitFor(() => expect(createdUrls).toEqual(["wss://pika.example.com/api/v1/node/connect?v=2"]));
		act(() => setCfg({ origin: "https://other.example.com", basePath: "/u/bob", paired: true }));
		await waitFor(() =>
			expect(createdUrls).toEqual([
				"wss://pika.example.com/api/v1/node/connect?v=2",
				"wss://other.example.com/u/bob/api/v1/node/connect?v=2",
			]),
		);
	});

	it.each([
		{ via: "setServerUrl" as const, url: "https://noauth-race.example.com" },
		{ via: "startPairing" as const, url: "https://auth-race.example.com" },
	])(
		"renders /deck without hanging when onConfigChange fires before $via resolves while AuthGate fetches are in-flight",
		async ({ via, url }) => {
			const baseFetch = fakeFetch();
			const delayedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => (
				await sleep(10), baseFetch(input, init)
			)) as typeof fetch;
			const paired: DesktopConfig = { origin: url, basePath: "/", paired: true };
			const race = makeBridge(UNPAIRED);
			race.bridge.setServerUrl = vi.fn(async (u: string) => {
				const cfg: DesktopConfig = via === "setServerUrl" ? paired : { origin: u, basePath: "/", paired: false };
				race.emitConfig(cfg);
				await sleep(1);
				return { ok: true, config: cfg };
			});
			if (via === "startPairing")
				race.startPairingSpy.mockImplementationOnce(async () => (race.emitConfig(paired), await sleep(5), { ok: true, config: paired }));
			window.electronAPI = race.bridge;
			await withStubbedFetch(delayedFetch, async () => {
				render(<App base="/" initialDesktopConfig={UNPAIRED} />);
				await submitPairing(url);
				if (via === "startPairing") await waitFor(() => expect(race.startPairingSpy).toHaveBeenCalledWith(url));
				await waitEl("[data-workspace-bar]", firstRender);
				if (via === "setServerUrl") expect(race.startPairingSpy).not.toHaveBeenCalled();
			});
		},
	);

	it.each(["cancel", "concurrent-pair"] as const)("skips startPairing on pending setServerUrl when interrupted by %s", async (mode) => {
		const pending = createDeferred<{ ok: boolean; config?: DesktopConfig }>();
		const setServerUrl = vi.fn(() => pending.promise);
		const { bridge, emitConfig, startPairingSpy, cancelPairingSpy } = makeBridge(UNPAIRED, { setServerUrl });
		const run = async () => {
			await submitPairing("https://slow-auth.example.com");
			await waitFor(() => expect(setServerUrl).toHaveBeenCalledWith("https://slow-auth.example.com"));
			if (mode === "cancel") await clickCancel(cancelPairingSpy);
			else {
				act(() => emitConfig({ origin: "https://already-paired.example.com", basePath: "/", paired: true }));
				await waitEl("[data-workspace-bar]", firstRender);
			}
			await act(async () => {
				pending.resolve({ ok: true, config: { origin: "https://slow-auth.example.com", basePath: "/", paired: false } });
				await Promise.resolve();
			});
			expect(startPairingSpy).not.toHaveBeenCalled();
			if (mode === "cancel") expect(screen.getByRole("heading", { name: "Connect to pika" })).toBeTruthy();
			else expect(q("[data-workspace-bar]")).not.toBeNull();
		};
		if (mode === "cancel") {
			mountDesktop(bridge, UNPAIRED);
			await run();
		} else {
			window.electronAPI = bridge;
			await withStubbedFetch(fakeFetch(), async () => {
				render(<App base="/" initialDesktopConfig={UNPAIRED} />);
				await run();
			});
		}
	});
});
