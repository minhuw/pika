import { QueryClient } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProviders, AppRoutes } from "../src/App";
import { PikaApi } from "../src/lib/api";
import type { DesktopLocalNodePolicy, DesktopLocalNodeStatus, DesktopState, PikaDesktopBridge } from "../src/lib/desktop";
import { ClientSettingsView, type ClientSettingsSection } from "../src/nodes/chrome/ClientSettingsView";
import { loadModelPreferences } from "../src/nodes/workspace/modelPreferences";
import { firstRender, renderApp, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";

function renderWithDesktop(ui: ReactNode, fetchImpl: typeof fetch, desktop: DesktopState, path = "/workspace") {
	const api = new PikaApi("/", fetchImpl);
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
	return render(
		<AppProviders api={api} queryClient={queryClient} desktop={desktop}>
			<MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
		</AppProviders>,
	);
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
		start: vi.fn(async () => {
			currentStatus = { ...currentStatus, running: true, pid: 5151 };
			return { ok: true, status: { ...currentStatus } };
		}),
		stop: vi.fn(async () => {
			currentStatus = { ...currentStatus, running: false, pid: undefined };
			return { ok: true, status: { ...currentStatus } };
		}),
		installService: vi.fn(async () => {
			currentStatus = { ...currentStatus, installed: true };
			return { ok: true, status: { ...currentStatus } };
		}),
		setStopOnQuit: vi.fn(async (enabled: boolean) => {
			currentStatus = { ...currentStatus, stopLocalNodeOnQuit: enabled };
			return enabled;
		}),
		setDesktopPolicy: vi.fn(async (policy: DesktopLocalNodePolicy, options?: { confirmed?: boolean }) => {
			if (policy === "control" && !options?.confirmed) {
				return { ok: false, policy: currentStatus.desktopPolicy ?? "off", error: "Confirmation required" };
			}
			currentStatus = { ...currentStatus, desktopPolicy: policy };
			return { ok: true, policy, rtcHelper: currentStatus.rtcHelper };
		}),
		installRtcHelper: vi.fn(async () => {
			currentStatus = {
				...currentStatus,
				rtcHelper: {
					...currentStatus.rtcHelper!,
					installed: true,
					plistValid: true,
				},
			};
			return {
				ok: true,
				installed: true,
				bundleId: currentStatus.rtcHelper!.bundleId,
				appPath: currentStatus.rtcHelper!.appPath,
				binaryPath: currentStatus.rtcHelper!.binaryPath,
			};
		}),
	};

	const bridge: PikaDesktopBridge = {
		platform: "darwin",
		getConfig: vi.fn(async () => ({ origin: "https://pika.example", basePath: "/", paired: true, clientName: "Alice MacBook" })),
		onConfigChange: vi.fn(() => () => {}),
		setServerUrl: vi.fn(async () => ({ ok: true })),
		startPairing: vi.fn(async () => ({ ok: true })),
		cancelPairing: vi.fn(async () => {}),
		signOut: vi.fn(async () => ({ origin: "https://pika.example", basePath: "/", paired: false })),
		createWebSocket: vi.fn() as unknown as PikaDesktopBridge["createWebSocket"],
		setBadgeCount: vi.fn(),
		notify: vi.fn(),
		closeNotification: vi.fn(),
		openExternal: vi.fn(async () => {}),
		onNavigate: vi.fn((listener: (route: string) => void) => {
			navigateListeners.add(listener);
			return () => {
				navigateListeners.delete(listener);
			};
		}),
		onToggleWorkspace: vi.fn(() => () => {}),
		localNode,
	};

	const desktop: DesktopState = {
		bridge,
		config: { origin: "https://pika.example", basePath: "/", paired: true, clientName: "Alice MacBook" },
		loading: false,
		setConfig: vi.fn(),
		markUnpaired: vi.fn(),
	};

	return {
		desktop,
		localNode,
		emitNavigate: (route: string) => {
			for (const listener of navigateListeners) listener(route);
		},
	};
}

describe("ClientSettingsView", () => {
	it("opens full-window Client Settings from Workspace ActivityRail without switching domain to Pika Archive, and closes via Back or Esc", async () => {
		const server = createFakeServer({ features: [] });
		renderApp("/workspace", server.fetch);
		await screen.findByText("Nodes are off on this server", {}, firstRender);

		// Confirm we start in Agents domain (not Pika Archive)
		expect(document.querySelector("[data-rail-domain='agents']")?.getAttribute("data-active")).toBe("true");
		expect(document.querySelector("[data-client-settings]")).toBeNull();

		// Open Settings directly from ActivityRail Settings button
		fireEvent.click(document.querySelector("[data-app-menu-open]")!);

		// Full-window Client Settings opens on General, leaving Agents domain untouched underneath
		await waitFor(() => expect(document.querySelector("[data-client-settings='general']")).not.toBeNull());
		expect(document.querySelector("[data-rail-domain='agents']")?.getAttribute("data-active")).toBe("true");
		expect(document.querySelector("[data-pika-archive-sidebar]")).toBeNull();

		// Switch to Models & Providers and persist default Thinking Effort & Service Tier
		fireEvent.click(document.querySelector("[data-client-settings-nav='models']")!);
		await waitFor(() => expect(document.querySelector("[data-client-settings-panel='models']")).not.toBeNull());
		fireEvent.click(document.querySelector("[data-default-thinking='xhigh']")!);
		fireEvent.click(document.querySelector("[data-default-tier='fast']")!);
		expect(loadModelPreferences().lastThinking).toBe("xhigh");
		expect(loadModelPreferences().lastServiceTier).toBe("fast");

		// Switch to Keyboard Shortcuts inside Client Settings
		fireEvent.click(document.querySelector("[data-client-settings-nav='shortcuts']")!);
		await waitFor(() => expect(document.querySelector("[data-client-settings-panel='shortcuts']")).not.toBeNull());
		expect(document.querySelector("[data-key-action='settings']")).not.toBeNull();

		// Editing keybindings JSON in textarea should NOT close Client Settings when pressing Esc inside the textarea
		fireEvent.click(document.querySelector("[data-keys-edit]")!);
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-keys-editor]")!;
		textarea.focus();
		fireEvent.keyDown(textarea, { key: "Escape" });
		expect(document.querySelector("[data-client-settings]")).not.toBeNull();

		// Pressing Back button closes Client Settings cleanly
		fireEvent.click(document.querySelector("[data-settings-close]")!);
		await waitFor(() => expect(document.querySelector("[data-client-settings]")).toBeNull());
		expect(screen.getByText("Nodes are off on this server")).toBeTruthy();

		// Re-open via Cmd+, (or Ctrl+Shift+,) and close via Esc
		window.dispatchEvent(new CustomEvent("pika:open-settings"));
		await waitFor(() => expect(document.querySelector("[data-client-settings='general']")).not.toBeNull());
		fireEvent.keyDown(window, { key: "Escape" });
		await waitFor(() => expect(document.querySelector("[data-client-settings]")).toBeNull());
	});

	it("opens Client Settings on top of Workspace when Desktop macOS menu sends /settings navigation", async () => {
		const server = createFakeServer({ features: [] });
		const { desktop, emitNavigate } = createMockDesktopState();
		renderWithDesktop(<AppRoutes />, server.fetch, desktop, "/workspace");
		await screen.findByText("Nodes are off on this server", {}, firstRender);

		emitNavigate("/settings");
		await waitFor(() => expect(document.querySelector("[data-client-settings='general']")).not.toBeNull());
		// Still in Workspace (did not jump out to standalone /settings Dashboard Layout)
		expect(document.querySelector("[data-sign-band]")).toBeNull();
		// Desktop & Local Node section is visible only when Desktop bridge exists
		expect(document.querySelector("[data-client-settings-nav='desktop']")).not.toBeNull();
	});

	it("renders Desktop & Local Node controls and enforces explicit confirmation before enabling full remote desktop control", async () => {
		const server = createFakeServer({ features: ["nodes"] });
		const { desktop, localNode } = createMockDesktopState();
		const onClose = vi.fn();
		let current: ClientSettingsSection = "desktop";

		const api = new PikaApi("/", server.fetch);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
		const wrap = (section: ClientSettingsSection) => (
			<AppProviders api={api} queryClient={queryClient} desktop={desktop}>
				<MemoryRouter initialEntries={["/workspace"]}>
					<ClientSettingsView
						section={section}
						onSelectSection={(next) => {
							current = next;
						}}
						onClose={onClose}
						darwinDesktop
						version="0.9.0"
					/>
				</MemoryRouter>
			</AppProviders>
		);

		const { rerender } = render(wrap(current));

		await waitFor(() => expect(document.querySelector("[data-local-node-pill]")?.textContent).toBe("Running"));

		// Toggle Stop local node on quit
		fireEvent.click(document.querySelector("[data-local-node-stop-on-quit]")!);
		await waitFor(() => expect(localNode.setStopOnQuit).toHaveBeenCalledWith(true));

		// Stop local node daemon
		fireEvent.click(document.querySelector("[data-local-node-stop]")!);
		await waitFor(() => expect(localNode.stop).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(document.querySelector("[data-local-node-pill]")?.textContent).toBe("Stopped"));

		// Clicking "Full control" must show confirmation guard before calling setDesktopPolicy(control, { confirmed: true })
		fireEvent.click(document.querySelector("[data-desktop-policy-option='control']")!);
		expect(localNode.setDesktopPolicy).not.toHaveBeenCalled();
		expect(document.querySelector("[data-desktop-policy-confirm]")).not.toBeNull();

		fireEvent.click(document.querySelector("[data-desktop-policy-confirm-accept]")!);
		await waitFor(() => expect(localNode.setDesktopPolicy).toHaveBeenCalledWith("control", { confirmed: true }));

		// Install RTC Screen Capture Helper
		fireEvent.click(document.querySelector("[data-local-node-install-rtc]")!);
		await waitFor(() => expect(localNode.installRtcHelper).toHaveBeenCalledTimes(1));

		// Desktop server pairing info lives in Account & Sessions
		rerender(wrap("sessions"));
		expect(document.querySelector("[data-client-settings-panel='sessions']")).not.toBeNull();
		expect(screen.getByText("https://pika.example")).toBeTruthy();
		expect(screen.getByText("Alice MacBook")).toBeTruthy();

		rerender(wrap("about"));
		expect(document.querySelector("[data-client-settings-panel='about']")).not.toBeNull();
	});

	it("hides Desktop & Local Node nav item on web clients without a Desktop bridge", () => {
		const server = createFakeServer({ features: ["nodes"] });
		renderWithApi(
			<ClientSettingsView section="general" onSelectSection={() => {}} onClose={() => {}} />,
			server.fetch,
			"/workspace",
		);
		expect(document.querySelector("[data-client-settings-nav='general']")).not.toBeNull();
		expect(document.querySelector("[data-client-settings-nav='models']")).not.toBeNull();
		expect(document.querySelector("[data-client-settings-nav='nodes']")).not.toBeNull();
		expect(document.querySelector("[data-client-settings-nav='shortcuts']")).not.toBeNull();
		expect(document.querySelector("[data-client-settings-nav='about']")).not.toBeNull();
		expect(document.querySelector("[data-client-settings-nav='desktop']")).toBeNull();
	});

	it("falls back to live workspace nodes in Nodes & Fleet when GET /api/v1/nodes returns 403 for Desktop pko_ tokens", async () => {
		const server = createFakeServer({ features: ["nodes"] });
		const { desktop } = createMockDesktopState();
		const openExternal = vi.mocked(desktop.bridge!.openExternal);
		const forbiddenFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/nodes")) {
				return new Response(JSON.stringify({ error: "forbidden" }), {
					status: 403,
					headers: { "content-type": "application/json" },
				});
			}
			return server.fetch(input, init);
		};

		renderWithDesktop(
			<ClientSettingsView
				section="nodes"
				onSelectSection={() => {}}
				onClose={() => {}}
				workspace={{
					nodes: [
						{
							info: { id: "node-local-1", name: "Alice Mini", host: "alice-mini.local", online: true, version: "0.1.0" },
							link: {
								kind: "ready",
								nodeFingerprint: "aa".repeat(32),
								welcome: {
									type: "welcome",
									node: "node-local-1",
									name: "Alice Mini",
									version: "0.1.0",
									protocolVersion: 1,
									host: "alice-mini.local",
									home: "/Users/alice",
									capabilities: ["checkouts", "agent"],
									limits: {
										maxRecordBytes: 1024,
										maxSnapshotBytes: 1024,
										maxReadBytes: 1024,
										maxUploadBytes: 1024,
										maxUploadChunkBytes: 1024,
									},
								},
							},
							terminals: [],
							listed: true,
							epoch: 1,
						},
					],
					onAddNode: vi.fn(),
				}}
			/>,
			forbiddenFetch,
			desktop,
			"/workspace",
		);

		await waitFor(() => expect(document.querySelector("[data-nodes-fleet-token-notice]")).not.toBeNull());
		expect(screen.queryByText("Something went wrong")).toBeNull();
		expect(document.querySelector("[data-settings-node-row='node-local-1']")?.textContent).toContain("Alice Mini");
		expect(document.querySelector("[data-settings-node-row='node-local-1']")?.textContent).toContain("E2E ready");
		expect(document.querySelector("[data-settings-add-node]")).toBeNull();

		const manageBtn = document.querySelector<HTMLButtonElement>("[data-settings-manage-nodes-web]")!;
		expect(manageBtn).not.toBeNull();
		fireEvent.click(manageBtn);
		expect(openExternal).toHaveBeenCalledWith("https://pika.example/nodes");
	});

	it("filters settings via live sidebar Search and jumps directly to the matching section", async () => {
		const server = createFakeServer({ features: ["nodes"] });
		let active: ClientSettingsSection = "general";
		const onSelectSection = vi.fn((next: ClientSettingsSection) => {
			active = next;
		});

		renderWithApi(
			<ClientSettingsView section={active} onSelectSection={onSelectSection} onClose={() => {}} />,
			server.fetch,
			"/settings",
		);

		const searchInput = document.querySelector<HTMLInputElement>("[data-settings-search]")!;
		// Pressing `/` focuses the search input.
		fireEvent.keyDown(window, { key: "/" });
		expect(document.activeElement).toBe(searchInput);

		fireEvent.change(searchInput, { target: { value: "magpie" } });
		const hit = await waitFor(() => {
			const el = document.querySelector<HTMLButtonElement>("[data-settings-search-hit='magpie']");
			if (!el) throw new Error("magpie hit not rendered");
			return el;
		});
		fireEvent.click(hit);
		expect(onSelectSection).toHaveBeenCalledWith("models");
		expect(searchInput.value).toBe("");
	});

	it("supports interactive Default Model selection and Favorites starring inside Models & Providers", async () => {
		const server = createFakeServer({ features: ["nodes"] });
		renderWithApi(
			<ClientSettingsView
				section="models"
				onSelectSection={() => {}}
				onClose={() => {}}
				workspace={{
					providers: [
						{
							providerId: "anthropic",
							name: "Anthropic",
							configured: true,
							models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200_000 }],
						},
						{
							providerId: "openai",
							name: "OpenAI",
							configured: true,
							models: [{ id: "gpt-5", name: "GPT-5", contextWindow: 400_000 }],
						},
					],
				}}
			/>,
			server.fetch,
			"/workspace",
		);

		fireEvent.click(document.querySelector("[data-default-model-trigger]")!);
		fireEvent.click(document.querySelector("[data-toggle-favorite-model='anthropic/claude-sonnet-4-5']")!);
		expect(loadModelPreferences().favorites).toEqual(["anthropic/claude-sonnet-4-5"]);
		expect(document.querySelector("[data-favorite-model-chip='anthropic/claude-sonnet-4-5']")).not.toBeNull();

		fireEvent.click(document.querySelector("[data-pick-default-model='openai/gpt-5']")!);
		expect(loadModelPreferences().lastModel).toEqual({ provider: "openai", modelId: "gpt-5" });
		expect(document.querySelector("[data-last-model]")?.textContent).toBe("GPT-5");
	});

	it("steps back from Node detail to Paired Fleet on first Esc, then closes Settings on second Esc", async () => {
		const server = createFakeServer({
			password: "secret",
			authenticated: true,
			nodes: [
				{
					id: "node-1",
					name: "Studio Mac",
					online: true,
					readAccess: false,
					legacyDeviceIds: [],
					host: "studio.local",
					lastSeenAt: "2026-12-01T10:00:00Z",
				},
			],
		});
		const onClose = vi.fn();
		renderWithApi(
			<ClientSettingsView section="nodes" onSelectSection={() => {}} onClose={onClose} />,
			server.fetch,
			"/settings/nodes",
		);

		const openNode = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-open-node='node-1']");
			if (!btn) throw new Error("node row not ready");
			return btn;
		});
		fireEvent.click(openNode);
		await waitFor(() => expect(document.querySelector("[data-node-detail='node-1']")).not.toBeNull());

		// First Esc steps back to the paired fleet list without closing Settings.
		fireEvent.keyDown(window, { key: "Escape" });
		await waitFor(() => expect(document.querySelector("[data-node-detail='node-1']")).toBeNull());
		expect(onClose).not.toHaveBeenCalled();

		// Second Esc closes Settings.
		fireEvent.keyDown(window, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
