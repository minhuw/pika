import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOUD_MODELS_KEY } from "../src/cloud/useCloudConversations";
import { MagpieSettingsSection } from "../src/components/MagpieSettingsSection";
import { ApiContext, PikaApi } from "../src/lib/api";
import { THEME_STORAGE_KEY } from "../src/lib/theme";
import type { ProvidersSettingsResponse, PutProviderInput } from "../src/lib/types";
import { ModelPickerPopover } from "../src/nodes/workspace/ModelPickerPopover";
import { SettingsPage } from "../src/pages/Settings";
import { renderWithApi } from "./support/render";
import { jsonResponse } from "./support/workspace";

const syncNode = (nodeId: string, name: string, online: boolean): ProvidersSettingsResponse["nodes"][number] => ({
	nodeId,
	name,
	online,
	cloudAgentV1: online,
	syncedRevision: null,
	snapshotRev: null,
	pairingGen: 1,
	syncedAt: null,
	providerCount: null,
	modelCount: null,
	error: null,
});

const emptySettings = (revision: number, nodes: ProvidersSettingsResponse["nodes"]): ProvidersSettingsResponse => ({
	vaultConfigured: true,
	revision,
	snapshotRev: revision,
	updatedAt: null,
	providers: [],
	nodes: nodes.map((n) => ({ ...n, syncedRevision: null, snapshotRev: null, providerCount: null, modelCount: null })),
});

afterEach(() => {
	localStorage.removeItem(THEME_STORAGE_KEY);
	delete document.documentElement.dataset.theme;
});

describe("SettingsPage & Unified Model Providers (MagpieSettingsSection redirect)", () => {
	it("loads, saves unified tenant gateway settings via /api/v1/settings/providers, clears API key input, and clears all", async () => {
		let state = emptySettings(0, [syncNode("node-mac", "MacBook Pro", true), syncNode("node-linux", "Build Box", false)]);
		const sentPuts: PutProviderInput[][] = [];
		let deletedCount = 0;
		const onRefreshAllModels = vi.fn();

		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/v1/nodes") return jsonResponse({ items: [] });
			if (url !== "/api/v1/settings/providers") return jsonResponse({ projects: [], conflicts: [], candidates: [] });
			if (init?.method === "PUT") {
				const body = JSON.parse(String(init.body)) as { providers: PutProviderInput[] };
				sentPuts.push(body.providers);
				const nextRev = state.revision + 1;
				state = {
					...state,
					revision: nextRev,
					snapshotRev: nextRev,
					updatedAt: Date.now(),
					providers: body.providers.map((p) => ({
						id: p.id,
						name: p.name ?? null,
						kind: p.kind ?? "magpie",
						api: p.api ?? "openai-completions",
						baseUrl: p.baseUrl ?? "",
						hasApiKey: Boolean(p.apiKey),
						keyHint: p.apiKey ? `••••${p.apiKey.slice(-4)}` : null,
						enabled: p.enabled !== false,
						cloudReady: Boolean(p.baseUrl?.startsWith("https://") && p.apiKey),
						cloudIssue: null,
						headers: p.headers ?? {},
						models: p.models ?? [],
						updatedAt: Date.now(),
					})),
					nodes: state.nodes.map((n) => ({
						...n,
						...(n.nodeId === "node-mac"
							? { syncedRevision: nextRev, snapshotRev: nextRev, providerCount: body.providers.length, modelCount: 9 }
							: {}),
					})),
				};
			} else if (init?.method === "DELETE") {
				deletedCount += 1;
				state = emptySettings(state.revision + 1, state.nodes);
			}
			return jsonResponse(state);
		};

		renderWithApi(<SettingsPage initialTab="models" workspace={{ onRefreshAllModels }} />, fetchImpl);
		await waitFor(() => expect(document.querySelector("[data-providers-empty]")).not.toBeNull());
		expect(document.querySelector("[data-direct-providers-section]")).toBeNull();
		expect(document.querySelector("[data-magpie-overrides-toggle]")).toBeNull();

		fireEvent.click(document.querySelector("[data-provider-add-magpie]")!);
		const urlInput = document.querySelector<HTMLInputElement>("[data-provider-url='0']")!;
		const keyInput = document.querySelector<HTMLInputElement>("[data-provider-key='0']")!;
		fireEvent.change(urlInput, { target: { value: "https://magpie.example.dev" } });
		fireEvent.change(keyInput, { target: { value: "mgp_test_key_4321" } });

		expect(document.querySelector("[data-providers-save-bar]")).not.toBeNull();
		fireEvent.click(document.querySelector("[data-providers-save-bar][data-providers-save] button[type='submit']")!);

		await waitFor(() => expect(sentPuts).toHaveLength(1));
		expect(sentPuts[0]).toEqual([
			{
				id: "magpie",
				name: "Magpie",
				kind: "magpie",
				api: "openai-completions",
				baseUrl: "https://magpie.example.dev",
				apiKey: "mgp_test_key_4321",
				enabled: true,
			},
		]);
		await waitFor(() => expect(document.querySelector<HTMLInputElement>("[data-provider-key='0']")?.value).toBe(""));
		expect([
			document.body.textContent?.includes("mgp_test_key_4321"),
			document.body.textContent?.includes("••••4321"),
			document.querySelector("[data-providers-summary]")?.textContent,
			document.querySelector("[data-provider-node-status='node-mac']")?.getAttribute("aria-label"),
			document.querySelector("[data-provider-node-status='node-linux']")?.getAttribute("aria-label"),
		]).toEqual([
			false,
			true,
			"1 provider · 1/2 up to date",
			"Has the latest providers (1 provider, 9 models)",
			"Will get the latest providers when it next connects",
		]);
		expect(onRefreshAllModels).toHaveBeenCalled();

		fireEvent.click(document.querySelector("[data-providers-clear]")!);
		fireEvent.click(document.querySelector("[data-providers-confirm-clear]")!);
		await waitFor(() => expect(deletedCount).toBe(1));
		await waitFor(() => expect(document.querySelector("[data-providers-empty]")).not.toBeNull());

		fireEvent.click(document.querySelector("[data-client-settings-nav='appearance']")!);
		fireEvent.click(await screen.findByRole("radio", { name: "Dark" }));
		expect([document.documentElement.dataset.theme, localStorage.getItem(THEME_STORAGE_KEY)]).toEqual(["dark", "dark"]);
	});

	it("shows unified Cloud readiness status, invalidates cloud models cache, and omits legacy Cloud Magpie card", async () => {
		let state = emptySettings(0, []);

		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/health") {
				return jsonResponse({ ok: true, features: ["nodes", "cloud_conversations"], cloudCapabilities: ["messages"] });
			}
			if (url !== "/api/v1/settings/providers") return jsonResponse({ projects: [], conflicts: [], candidates: [] });
			if (init?.method === "PUT") {
				const body = JSON.parse(String(init.body)) as { providers: PutProviderInput[] };
				const nextRev = state.revision + 1;
				state = {
					...state,
					revision: nextRev,
					snapshotRev: nextRev,
					updatedAt: Date.now(),
					providers: body.providers.map((p) => {
						const prev = state.providers.find((x) => x.id === p.id);
						const nextUrl = p.baseUrl ?? "";
						const nextHasKey = Boolean(p.apiKey) || Boolean(prev?.hasApiKey);
						const isPublicHttps = nextUrl.startsWith("https://");
						return {
							id: p.id,
							name: p.name ?? null,
							kind: p.kind ?? "magpie",
							api: p.api ?? "openai-completions",
							baseUrl: nextUrl,
							hasApiKey: nextHasKey,
							keyHint: p.apiKey ? `••••${p.apiKey.slice(-4)}` : (prev?.keyHint ?? null),
							enabled: p.enabled !== false,
							cloudReady: isPublicHttps && nextHasKey,
							cloudIssue: isPublicHttps
								? nextHasKey
									? null
									: "An API key is required for Cloud Conversations."
								: "Cloud URL must use https://.",
							headers: {},
							models: [],
							updatedAt: Date.now(),
						};
					}),
				};
			} else if (init?.method === "DELETE") {
				state = emptySettings(state.revision + 1, []);
			}
			return jsonResponse(state);
		};

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
		const api = new PikaApi("/", fetchImpl);

		render(
			<ApiContext.Provider value={api}>
				<QueryClientProvider client={qc}>
					<MagpieSettingsSection cloudEnabled />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		await waitFor(() => expect(document.querySelector("[data-providers-empty]")).not.toBeNull());

		// Local loopback URL -> Nodes only + Cloud issue
		fireEvent.click(document.querySelector("[data-provider-add-magpie]")!);
		fireEvent.change(document.querySelector("[data-provider-url='0']")!, { target: { value: "http://127.0.0.1:3425" } });
		fireEvent.change(document.querySelector("[data-provider-key='0']")!, { target: { value: "mgp_local_1234" } });
		fireEvent.click(document.querySelector("[data-providers-save-bar][data-providers-save] button[type='submit']")!);

		await waitFor(() => expect(document.querySelector("[data-provider-cloud-status='nodes-only']")).not.toBeNull());
		expect(document.querySelector("[data-provider-cloud-issue='magpie']")?.textContent).toContain("Cloud URL must use https://.");
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: CLOUD_MODELS_KEY });

		// Switch to public HTTPS URL + new key for changed origin -> Cloud ready
		fireEvent.change(document.querySelector("[data-provider-url='0']")!, { target: { value: "https://magpie.example.dev" } });
		fireEvent.change(document.querySelector("[data-provider-key='0']")!, { target: { value: "mgp_cloud_5678" } });
		fireEvent.click(document.querySelector("[data-providers-save-bar][data-providers-save] button[type='submit']")!);
		await waitFor(() => expect(document.querySelector("[data-provider-cloud-status='ready']")).not.toBeNull());
		expect(document.querySelector("[data-provider-cloud-issue='magpie']")).toBeNull();
		expect(document.querySelector("[data-cloud-magpie-settings]")).toBeNull();

		// Clear all invalidates cloud models cache
		invalidateSpy.mockClear();
		fireEvent.click(document.querySelector("[data-providers-clear]")!);
		fireEvent.click(document.querySelector("[data-providers-confirm-clear]")!);
		await waitFor(() => expect(document.querySelector("[data-providers-empty]")).not.toBeNull());
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: CLOUD_MODELS_KEY });
	});
});

describe("ModelPickerPopover empty unconfigured CTA", () => {
	it("shows Configure Model Providers CTA when 0 providers are configured", async () => {
		const onConnectProvider = vi.fn();
		render(
			<ModelPickerPopover
				providers={[
					{
						providerId: "anthropic",
						name: "Anthropic",
						configured: false,
						models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
					},
				]}
				canManageProviders
				onConnectProvider={onConnectProvider}
				onSelect={vi.fn()}
				preferences={{ favorites: [], recents: [] }}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Select model" }));
		fireEvent.click(await screen.findByRole("button", { name: /Configure Model Providers/ }));
		expect(onConnectProvider).toHaveBeenCalledWith("magpie");
	});
});
