import { QueryClient } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppProviders, AppRoutes } from "../src/App";
import { useToast } from "../src/components/ui";
import { PikaApi } from "../src/lib/api";
import {
	type DesktopLocalNodePolicy,
	type DesktopLocalNodeStatus,
	type DesktopState,
	describeLocalNodeLinkIssue,
	type PikaDesktopBridge,
} from "../src/lib/desktop";
import { type ClientSettingsSection, ClientSettingsView } from "../src/nodes/chrome/ClientSettingsView";
import { getDesktopNotificationsEnabled } from "../src/nodes/desktopNotificationPreferences";
import { loadDefaultLanguage, loadModelPreferences, saveLastSelection } from "../src/nodes/workspace/modelPreferences";
import { NodeLinkState } from "../src/pages/workspace/WorkspaceSidebars";
import { firstRender, preloadWorkspace, renderApp, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { jsonResponse, MULTI_PROVIDER_CATALOG, makeNodeView } from "./support/workspace";

const noop = () => {};
const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const waitEl = <T extends Element = HTMLElement>(sel: string) =>
	waitFor(() => {
		const el = document.querySelector<T>(sel);
		if (!el) throw new Error(`${sel} not ready`);
		return el;
	});

function SettingsToastTrigger() {
	const toast = useToast();
	return (
		<button
			type="button"
			data-emit-settings-toast
			onClick={() => toast.show("Settings saved", { timeout: 2200, data: { settingsToast: true } })}
		>
			Emit settings toast
		</button>
	);
}

function renderWithDesktop(ui: ReactNode, fetchImpl: typeof fetch, desktop: DesktopState, path = "/workspace") {
	const api = new PikaApi("/", fetchImpl);
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
	const wrap = (node: ReactNode) => (
		<AppProviders api={api} queryClient={queryClient} desktop={desktop}>
			<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>
		</AppProviders>
	);
	const view = render(wrap(ui));
	return { ...view, rerenderUi: (next: ReactNode) => view.rerender(wrap(next)) };
}

afterEach(() => {
	cleanup();
	localStorage.clear();
});

function createMockDesktopState(initialStatus?: Partial<DesktopLocalNodeStatus>) {
	let currentStatus: DesktopLocalNodeStatus = {
		installed: true,
		running: true,
		pid: 4242,
		nodeHome: "/Users/alice/.pika-node",
		platform: "darwin",
		stopLocalNodeOnQuit: false,
		desktopPolicy: "off",
		nodeFingerprint: "sha256:abcd1234",
		rtcHelper: {
			supported: true,
			bundleId: "dev.minhuw.pika.rtc-helper",
			bundleName: "Pika RTC Helper.app",
			appPath: "/Applications/Pika RTC Helper.app",
			binaryPath: "/Applications/Pika RTC Helper.app/Contents/MacOS/pika-rtc-helper",
			installed: false,
			plistValid: false,
		},
		...initialStatus,
	};
	const navigateListeners = new Set<(route: string) => void>();
	const localNode = {
		getStatus: vi.fn(async () => ({ ...currentStatus })),
		start: vi.fn(async () => ({ ok: true, status: (currentStatus = { ...currentStatus, running: true, pid: 5151 }) })),
		stop: vi.fn(async () => ({ ok: true, status: (currentStatus = { ...currentStatus, running: false, pid: undefined }) })),
		installService: vi.fn(
			async (): Promise<{
				ok: boolean;
				error?: string;
				deferredRestart?: boolean;
				deferredReason?: string;
				activeRuns?: number;
				status?: DesktopLocalNodeStatus;
			}> => ({
				ok: true,
				status: (currentStatus = { ...currentStatus, installed: true }),
			}),
		),
		setStopOnQuit: vi.fn(async (enabled: boolean) => {
			currentStatus = { ...currentStatus, stopLocalNodeOnQuit: enabled };
			return enabled;
		}),
		setDesktopPolicy: vi.fn(async (policy: DesktopLocalNodePolicy, options?: { confirmed?: boolean }) => {
			if (policy === "control" && !options?.confirmed)
				return { ok: false, policy: currentStatus.desktopPolicy ?? "off", error: "Confirmation required" };
			currentStatus = { ...currentStatus, desktopPolicy: policy };
			return { ok: true, policy, rtcHelper: currentStatus.rtcHelper };
		}),
		installRtcHelper: vi.fn(async () => {
			currentStatus = { ...currentStatus, rtcHelper: { ...currentStatus.rtcHelper!, installed: true, plistValid: true } };
			const { bundleId, appPath, binaryPath } = currentStatus.rtcHelper!;
			return { ok: true, installed: true, bundleId, appPath, binaryPath };
		}),
	};
	const config = { origin: "https://pika.example", basePath: "/", paired: true, clientName: "Alice MacBook" };
	const bridge: PikaDesktopBridge = {
		platform: "darwin",
		getConfig: vi.fn(async () => config),
		onConfigChange: vi.fn(() => noop),
		setServerUrl: vi.fn(async () => ({ ok: true })),
		startPairing: vi.fn(async () => ({ ok: true })),
		cancelPairing: vi.fn(async () => {}),
		signOut: vi.fn(async () => ({ origin: config.origin, basePath: "/", paired: false })),
		createWebSocket: vi.fn() as unknown as PikaDesktopBridge["createWebSocket"],
		setBadgeCount: vi.fn(),
		notify: vi.fn(),
		closeNotification: vi.fn(),
		openExternal: vi.fn(async () => {}),
		onNavigate: vi.fn((fn: (route: string) => void) => {
			navigateListeners.add(fn);
			return () => navigateListeners.delete(fn);
		}),
		onToggleWorkspace: vi.fn(() => noop),
		localNode,
	};
	const desktop: DesktopState = { bridge, config, loading: false, setConfig: vi.fn(), markUnpaired: vi.fn() };
	return { desktop, localNode, emitNavigate: (route: string) => navigateListeners.forEach((fn) => fn(route)) };
}

describe("ClientSettingsView", () => {
	beforeAll(preloadWorkspace, 60_000);

	it("opens full-window Client Settings from Workspace ActivityRail without switching domain to Pika Archive, and closes via Back or Esc", async () => {
		renderApp("/workspace", createFakeServer({ features: [] }).fetch);
		await screen.findByText("Nodes are off on this server", {}, firstRender);
		expect(q("[data-rail-domain='agents']")?.getAttribute("data-active")).toBe("true");
		expect(q("[data-client-settings]")).toBeNull();

		fireEvent.click(q("[data-app-menu-open]")!);
		await waitFor(() => expect(q("[data-client-settings='general']")).not.toBeNull());
		expect(q("[data-appearance-section]")).toBeNull();
		expect(q("[data-rail-domain='agents']")?.getAttribute("data-active")).toBe("true");
		expect(q("[data-pika-archive-sidebar]")).toBeNull();

		fireEvent.click(q("[data-client-settings-nav='appearance']")!);
		await waitFor(() => expect(q("[data-client-settings-panel='appearance']")).not.toBeNull());
		expect(q("[data-appearance-section]")).not.toBeNull();
		fireEvent.click(q("[data-settings-theme-option='dark']")!);
		expect(document.documentElement.dataset.theme).toBe("dark");
		fireEvent.click(q("[data-settings-theme-option='light']")!);
		expect(document.documentElement.dataset.theme).toBe("light");

		fireEvent.click(q("[data-client-settings-nav='models']")!);
		await waitFor(() => expect(q("[data-client-settings-panel='models']")).not.toBeNull());
		fireEvent.click(q("[data-default-thinking='xhigh']")!);
		fireEvent.click(q("[data-default-tier='fast']")!);
		expect(loadModelPreferences().lastThinking).toBe("xhigh");
		expect(loadModelPreferences().lastServiceTier).toBe("fast");

		fireEvent.click(q("[data-client-settings-nav='shortcuts']")!);
		await waitFor(() => expect(q("[data-client-settings-panel='shortcuts']")).not.toBeNull());
		expect(q("[data-key-action='settings']")).not.toBeNull();

		fireEvent.click(q("[data-keys-edit]")!);
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-keys-editor]")!;
		textarea.focus();
		fireEvent.keyDown(textarea, { key: "Escape" });
		expect(q("[data-client-settings]")).not.toBeNull();

		fireEvent.click(q("[data-settings-close]")!);
		await waitFor(() => expect(q("[data-client-settings]")).toBeNull());
		expect(screen.getByText("Nodes are off on this server")).toBeTruthy();

		window.dispatchEvent(new CustomEvent("pika:open-settings"));
		await waitFor(() => expect(q("[data-client-settings='general']")).not.toBeNull());
		fireEvent.keyDown(window, { key: "Escape" });
		await waitFor(() => expect(q("[data-client-settings]")).toBeNull());
	});

	it("keeps Client Settings open on Escape from inside the toast viewport, but still closes on Escape from outside while a toast is visible", async () => {
		const onClose = vi.fn();
		renderWithApi(
			<>
				<ClientSettingsView section="general" onSelectSection={noop} onClose={onClose} />
				<SettingsToastTrigger />
			</>,
			createFakeServer({ features: ["nodes"] }).fetch,
			"/settings",
		);
		fireEvent.click(q("[data-emit-settings-toast]")!);
		const toast = await waitEl("[data-settings-toast]");
		const viewport = toast.closest("[data-slot='toast-viewport']");
		expect(viewport).not.toBeNull();
		fireEvent.keyDown(toast, { key: "Escape" });
		expect(q("[data-client-settings]")).not.toBeNull();
		expect(onClose).not.toHaveBeenCalled();
		if (!q("[data-settings-toast]")) fireEvent.click(q("[data-emit-settings-toast]")!);
		const visibleToast = await waitEl("[data-settings-toast]");
		expect(visibleToast.closest("[data-slot='toast-viewport']")).not.toBeNull();
		fireEvent.keyDown(window, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("opens Client Settings on top of Workspace when Desktop macOS menu sends /settings navigation", async () => {
		const { desktop, emitNavigate } = createMockDesktopState();
		renderWithDesktop(<AppRoutes />, createFakeServer({ features: [] }).fetch, desktop, "/workspace");
		await screen.findByText("Nodes are off on this server", {}, firstRender);
		emitNavigate("/settings");
		await waitFor(() => expect(q("[data-client-settings='general']")).not.toBeNull());
		expect(q("[data-sign-band]")).toBeNull();
		expect(q("[data-client-settings-nav='desktop']")).not.toBeNull();
	});

	it("renders Desktop & Local Node controls and enforces explicit confirmation before enabling full remote desktop control", async () => {
		const { desktop, localNode } = createMockDesktopState();
		const viewFor = (section: ClientSettingsSection) => (
			<ClientSettingsView section={section} onSelectSection={noop} onClose={vi.fn()} darwinDesktop version="0.9.0" />
		);
		const { rerenderUi } = renderWithDesktop(viewFor("desktop"), createFakeServer({ features: ["nodes"] }).fetch, desktop);

		await waitFor(() => expect(q("[data-local-node-pill]")?.textContent).toBe("Running"));
		fireEvent.click(q("[data-local-node-stop-on-quit]")!);
		await waitFor(() => expect(localNode.setStopOnQuit).toHaveBeenCalledWith(true));
		fireEvent.click(q("[data-local-node-stop]")!);
		await waitFor(() => expect(localNode.stop).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(q("[data-local-node-pill]")?.textContent).toBe("Stopped"));

		fireEvent.click(q("[data-desktop-policy-option='control']")!);
		expect(localNode.setDesktopPolicy).not.toHaveBeenCalled();
		expect(q("[data-desktop-policy-confirm]")).not.toBeNull();
		fireEvent.click(q("[data-desktop-policy-confirm-accept]")!);
		await waitFor(() => expect(localNode.setDesktopPolicy).toHaveBeenCalledWith("control", { confirmed: true }));
		fireEvent.click(q("[data-local-node-install-rtc]")!);
		await waitFor(() => expect(localNode.installRtcHelper).toHaveBeenCalledTimes(1));

		rerenderUi(viewFor("sessions"));
		expect(q("[data-client-settings-panel='sessions']")).not.toBeNull();
		expect(screen.getByText("https://pika.example")).toBeTruthy();
		expect(screen.getByText("Alice MacBook")).toBeTruthy();
		rerenderUi(viewFor("about"));
		expect(q("[data-client-settings-panel='about']")).not.toBeNull();
	});

	it("hides Desktop & Local Node nav item on web clients without a Desktop bridge", () => {
		renderWithApi(
			<ClientSettingsView section="general" onSelectSection={noop} onClose={noop} />,
			createFakeServer({ features: ["nodes"] }).fetch,
			"/workspace",
		);
		for (const nav of ["general", "appearance", "models", "nodes", "shortcuts", "about"])
			expect(q(`[data-client-settings-nav='${nav}']`)).not.toBeNull();
		expect(q("[data-client-settings-nav='desktop']")).toBeNull();
	});

	it("toggles Desktop notifications & Dock badge from the Desktop settings section", async () => {
		const { desktop } = createMockDesktopState();
		renderWithDesktop(
			<ClientSettingsView section="desktop" onSelectSection={noop} onClose={noop} darwinDesktop version="0.9.0" />,
			createFakeServer({ features: ["nodes"] }).fetch,
			desktop,
		);
		const toggle = await waitEl<HTMLInputElement>("[data-desktop-notifications-toggle]");
		expect(getDesktopNotificationsEnabled()).toBe(true);
		fireEvent.click(toggle);
		await waitFor(() => expect(getDesktopNotificationsEnabled()).toBe(false));
		fireEvent.click(toggle);
		await waitFor(() => expect(getDesktopNotificationsEnabled()).toBe(true));
	});

	it("falls back to live workspace nodes in Nodes & Fleet when GET /api/v1/nodes returns 403 for Desktop pko_ tokens", async () => {
		const server = createFakeServer({ features: ["nodes"] });
		const { desktop } = createMockDesktopState();
		const openExternal = vi.mocked(desktop.bridge!.openExternal);
		const forbiddenFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			return url.includes("/api/v1/nodes") ? jsonResponse({ error: "forbidden" }, 403) : server.fetch(input, init);
		};
		const localNodeView = makeNodeView("node-local-1", [], {
			name: "Alice Mini",
			host: "alice-mini.local",
			home: "/Users/alice",
			capabilities: ["terminal", "files", "agent"],
			fingerprint: "aa".repeat(32),
		});
		renderWithDesktop(
			<ClientSettingsView
				section="nodes"
				onSelectSection={noop}
				onClose={noop}
				workspace={{ nodes: [{ ...localNodeView, info: { ...localNodeView.info, version: "0.1.0" } }], onAddNode: vi.fn() }}
			/>,
			forbiddenFetch,
			desktop,
		);

		await waitFor(() => expect(q("[data-nodes-fleet-token-notice]")).not.toBeNull());
		expect(screen.queryByText("Something went wrong")).toBeNull();
		const rowText = q("[data-settings-node-row='node-local-1']")?.textContent;
		expect(rowText).toContain("Alice Mini");
		expect(rowText).toContain("E2E ready");
		expect(q("[data-settings-add-node]")).toBeNull();
		const manageBtn = document.querySelector<HTMLButtonElement>("[data-settings-manage-nodes-web]")!;
		expect(manageBtn).not.toBeNull();
		fireEvent.click(manageBtn);
		expect(openExternal).toHaveBeenCalledWith("https://pika.example/settings/nodes");
	});

	it("filters settings via live sidebar Search and jumps directly to the matching section", async () => {
		const onSelectSection = vi.fn();
		renderWithApi(
			<ClientSettingsView section="general" onSelectSection={onSelectSection} onClose={noop} />,
			createFakeServer({ features: ["nodes"] }).fetch,
			"/settings",
		);
		const searchInput = document.querySelector<HTMLInputElement>("[data-settings-search]")!;
		fireEvent.keyDown(window, { key: "/" });
		expect(document.activeElement).toBe(searchInput);
		fireEvent.change(searchInput, { target: { value: "theme" } });
		fireEvent.click(await waitEl<HTMLButtonElement>("[data-settings-search-hit='theme']"));
		expect(onSelectSection).toHaveBeenCalledWith("appearance");
		expect(searchInput.value).toBe("");
		fireEvent.change(searchInput, { target: { value: "magpie" } });
		fireEvent.click(await waitEl<HTMLButtonElement>("[data-settings-search-hit='magpie']"));
		expect(onSelectSection).toHaveBeenCalledWith("models");
		fireEvent.change(searchInput, { target: { value: "简体中文" } });
		fireEvent.click(await waitEl<HTMLButtonElement>("[data-settings-search-hit='response-language']"));
		expect(onSelectSection).toHaveBeenCalledWith("general");
		expect(searchInput.value).toBe("");
	});

	it("configures default response language presets, custom values, validation, and persists independently from model preferences", () => {
		renderWithApi(
			<ClientSettingsView section="general" onSelectSection={noop} onClose={noop} />,
			createFakeServer({ features: ["nodes"] }).fetch,
			"/settings",
		);
		expect(q("[data-client-language-section]")).not.toBeNull();
		expect(q("[data-default-language-value]")?.textContent).toBe("Auto");
		expect(loadDefaultLanguage()).toBeUndefined();

		fireEvent.click(q("[data-default-language-option='简体中文']")!);
		expect(loadDefaultLanguage()).toBe("简体中文");
		expect(q("[data-default-language-value]")?.textContent).toBe("简体中文");

		// Model preference updates must never clobber the configured response language.
		saveLastSelection({ provider: "openai", modelId: "gpt-5", thinking: "high" }, { favorites: [], recents: [] });
		expect(loadDefaultLanguage()).toBe("简体中文");

		// Custom language validation + apply
		fireEvent.click(q("[data-default-language-custom-toggle]")!);
		const customInput = document.querySelector<HTMLInputElement>("[data-default-language-custom-input]")!;
		fireEvent.change(customInput, { target: { value: "reset" } });
		fireEvent.click(q("[data-default-language-custom-apply]")!);
		expect(q("[data-default-language-custom-error]")).not.toBeNull();
		expect(loadDefaultLanguage()).toBe("简体中文");

		fireEvent.change(customInput, { target: { value: "Français" } });
		fireEvent.click(q("[data-default-language-custom-apply]")!);
		expect(q("[data-default-language-custom-error]")).toBeNull();
		expect(loadDefaultLanguage()).toBe("Français");
		expect(q("[data-default-language-value]")?.textContent).toBe("Français");

		// Reset back to Auto
		fireEvent.click(q("[data-default-language-option='auto']")!);
		expect(loadDefaultLanguage()).toBeUndefined();
		expect(q("[data-default-language-value]")?.textContent).toBe("Auto");
	});

	it("supports interactive Default Model selection and Favorites starring inside Models & Providers", async () => {
		renderWithApi(
			<ClientSettingsView section="models" onSelectSection={noop} onClose={noop} workspace={{ providers: MULTI_PROVIDER_CATALOG }} />,
			createFakeServer({ features: ["nodes"] }).fetch,
			"/workspace",
		);
		fireEvent.click(q("[data-default-model-trigger]")!);
		fireEvent.click(q("[data-toggle-favorite-model='anthropic/claude-sonnet-4-5']")!);
		expect(loadModelPreferences().favorites).toEqual(["anthropic/claude-sonnet-4-5"]);
		expect(q("[data-favorite-model-chip='anthropic/claude-sonnet-4-5']")).not.toBeNull();
		fireEvent.click(q("[data-pick-default-model='openai/gpt-5']")!);
		expect(loadModelPreferences().lastModel).toEqual({ provider: "openai", modelId: "gpt-5" });
		expect(q("[data-last-model]")?.textContent).toBe("GPT-5");
	});

	it("steps back from Node detail to Paired Fleet on first Esc, then closes Settings on second Esc", async () => {
		const server = createFakeServer({
			password: "secret",
			authenticated: true,
			nodes: [
				{ id: "node-1", name: "Studio Mac", online: true, readAccess: false, host: "studio.local", lastSeenAt: "2026-12-01T10:00:00Z" },
			],
		});
		const onClose = vi.fn();
		renderWithApi(<ClientSettingsView section="nodes" onSelectSection={noop} onClose={onClose} />, server.fetch, "/settings/nodes");
		fireEvent.click(await waitEl<HTMLButtonElement>("[data-open-node='node-1']"));
		await waitFor(() => expect(q("[data-node-detail='node-1']")).not.toBeNull());
		fireEvent.keyDown(window, { key: "Escape" });
		await waitFor(() => expect(q("[data-node-detail='node-1']")).toBeNull());
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.keyDown(window, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("surfaces actionable local pika-node link and version-mismatch diagnostics in NodeLinkState and Desktop settings", async () => {
		expect(
			describeLocalNodeLinkIssue(
				{
					running: true,
					daemonVersion: "0.3.0",
					serverUrl: "https://pika-dev.example",
					linkState: "offline",
					linkUrl: "wss://pika-dev.example/api/node/ws",
					linkError: "HTTP 404",
				},
				{ serverVersion: "0.2.0", currentOrigin: "https://pika-dev.example", currentBasePath: "/" },
			),
		).toEqual({
			tone: "yellow",
			title: "Local pika-node and server versions do not match",
			detail: expect.stringContaining("Local daemon v0.3.0 received HTTP 404"),
		});
		expect(
			describeLocalNodeLinkIssue(
				{ running: true, serverUrl: "https://other.example", linkState: "online" },
				{ serverVersion: "0.3.0", currentOrigin: "https://pika-dev.example", currentBasePath: "/" },
			)?.title,
		).toBe("Local pika-node is registered to a different server");
		expect(
			describeLocalNodeLinkIssue(
				{ running: true, serverUrl: "https://pika-dev.example", linkState: "offline", linkError: "credential revoked" },
				{ serverVersion: "0.3.0", currentOrigin: "https://pika-dev.example", currentBasePath: "/" },
			),
		).toMatchObject({ tone: "red", title: "Local pika-node authentication rejected" });

		const { desktop } = createMockDesktopState({
			nodeRegistered: true,
			nodePublicKey: "pub-local",
			serverUrl: "https://pika.example",
			daemonVersion: "0.3.0",
			linkState: "offline",
			linkUrl: "wss://pika.example/api/node/ws",
			linkError: "HTTP 404",
		});
		const healthFetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/health")) return jsonResponse({ ok: true, version: "0.2.0", basePath: "/", features: ["nodes"] });
			return jsonResponse({});
		}) as typeof fetch;

		const offlineView = makeNodeView("mini", [], { ready: false, publicKey: "pub-local" });
		const stubClient = {} as never;
		const { unmount } = renderWithDesktop(<NodeLinkState view={offlineView} client={stubClient} />, healthFetch, desktop);
		const issue = await waitEl("[data-local-node-link-issue]");
		expect(issue.textContent).toContain("Local pika-node and server versions do not match");
		expect(issue.textContent).toContain("v0.3.0");
		expect(issue.textContent).toContain("v0.2.0");
		expect(q("[data-local-node-status-text]")?.textContent).toContain("HTTP 404");
		unmount();

		renderWithDesktop(<ClientSettingsView section="desktop" onSelectSection={noop} onClose={noop} />, healthFetch, desktop);
		const settingsIssue = await waitEl("[data-local-node-link-issue]");
		expect(settingsIssue.textContent).toContain("Local pika-node and server versions do not match");
	});

	it("shows calm bundled pika-node update Callout with idle-gated Reload local node action", async () => {
		const { desktop, localNode } = createMockDesktopState({
			daemonVersion: "0.9.0",
			daemonBuildNumber: 11,
			bundledVersion: "0.10.0",
			bundledBuildNumber: 12,
			bundledUpdatePending: true,
		});
		localNode.installService
			.mockResolvedValueOnce({
				ok: true,
				deferredRestart: true,
				deferredReason: "active-runs",
				activeRuns: 2,
				status: {
					installed: true,
					running: true,
					pid: 4242,
					daemonVersion: "0.9.0",
					daemonBuildNumber: 11,
					bundledVersion: "0.10.0",
					bundledBuildNumber: 12,
					bundledUpdatePending: true,
				},
			})
			.mockResolvedValueOnce({
				ok: true,
				status: {
					installed: true,
					running: true,
					pid: 5152,
					daemonVersion: "0.10.0",
					daemonBuildNumber: 12,
					bundledVersion: "0.10.0",
					bundledBuildNumber: 12,
				},
			});

		renderWithDesktop(
			<ClientSettingsView section="desktop" onSelectSection={noop} onClose={noop} />,
			createFakeServer({ features: ["nodes"] }).fetch,
			desktop,
		);
		const callout = await waitEl("[data-local-node-bundled-update]");
		expect(callout.textContent).toContain("A newer bundled pika-node is ready");
		expect(callout.textContent).toContain("v0.9.0 (build 11)");
		expect(callout.textContent).toContain("v0.10.0 (build 12)");

		fireEvent.click(q("[data-local-node-reload]")!);
		await waitFor(() => expect(localNode.installService).toHaveBeenCalledTimes(1));
		expect(await screen.findByText(/Reload deferred while 2 active sessions are running/)).toBeTruthy();

		fireEvent.click(q("[data-local-node-reload]")!);
		await waitFor(() => expect(localNode.installService).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(q("[data-local-node-bundled-update]")).toBeNull());
	});
});
