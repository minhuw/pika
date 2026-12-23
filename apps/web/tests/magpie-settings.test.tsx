import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOUD_MODELS_KEY } from "../src/cloud/useCloudConversations";
import { MagpieSettingsSection } from "../src/components/MagpieSettingsSection";
import { ApiContext, type MagpieSettingsResponse, PikaApi } from "../src/lib/api";
import { THEME_STORAGE_KEY } from "../src/lib/theme";
import { ModelPickerPopover } from "../src/nodes/workspace/ModelPickerPopover";
import { SettingsPage } from "../src/pages/Settings";
import { renderWithApi } from "./support/render";
import { jsonResponse } from "./support/workspace";

const magpieNode = (nodeId: string, name: string, online: boolean): MagpieSettingsResponse["nodes"][number] =>
	({ nodeId, name, online, overrideBaseUrl: null, syncedRevision: null, syncedAt: null, modelCount: null, effectiveBaseUrl: null, error: null });
const emptySettings = (revision: number, nodes: MagpieSettingsResponse["nodes"]): MagpieSettingsResponse => ({
	vaultConfigured: true, configured: false, revision, baseUrl: null, hasApiKey: false, keyHint: null, nodeOverrides: {}, updatedAt: null,
	nodes: nodes.map((n) => ({ ...n, overrideBaseUrl: null, syncedRevision: null, modelCount: null })),
});

afterEach(() => { localStorage.removeItem(THEME_STORAGE_KEY); delete document.documentElement.dataset.theme; });

describe("SettingsPage & MagpieSettingsSection", () => {
	it("loads, saves with per-node URL override, clears API key input, and disconnects Magpie", async () => {
		let state = emptySettings(0, [magpieNode("node-mac", "MacBook Pro", true), magpieNode("node-linux", "Build Box", false)]);
		const sentPuts: unknown[] = [];
		let deletedCount = 0;
		const onRefreshAllModels = vi.fn();

		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/v1/nodes") return jsonResponse({ items: [] });
			if (url !== "/api/v1/settings/magpie") return jsonResponse({ projects: [], conflicts: [], candidates: [] });
			if (init?.method === "PUT") {
				const body = JSON.parse(String(init.body)) as { baseUrl?: string; apiKey?: string; nodeOverrides?: Record<string, { baseUrl: string | null }> };
				sentPuts.push(body);
				const macUrl = body.nodeOverrides?.["node-mac"]?.baseUrl;
				state = {
					...state, configured: true, revision: state.revision + 1, baseUrl: body.baseUrl ?? state.baseUrl,
					hasApiKey: Boolean(body.apiKey) || state.hasApiKey, keyHint: body.apiKey ? `••••${body.apiKey.slice(-4)}` : state.keyHint,
					nodeOverrides: macUrl ? { "node-mac": { baseUrl: macUrl } } : {}, updatedAt: Date.now(),
					nodes: state.nodes.map((n) => ({ ...n, overrideBaseUrl: body.nodeOverrides?.[n.nodeId]?.baseUrl ?? null, ...(n.nodeId === "node-mac" ? { syncedRevision: state.revision + 1, modelCount: 9 } : {}) })),
				};
			} else if (init?.method === "DELETE") { deletedCount += 1; state = emptySettings(state.revision + 1, state.nodes); }
			return jsonResponse(state);
		};

		renderWithApi(<SettingsPage initialTab="models" workspace={{ onRefreshAllModels }} />, fetchImpl);
		const urlInput = (await screen.findByLabelText("Default Gateway URL")) as HTMLInputElement;
		const keyInput = screen.getByLabelText("API Key") as HTMLInputElement;
		fireEvent.click(document.querySelector("[data-magpie-overrides-toggle]")!);
		for (const [el, value] of [
			[urlInput, "https://magpie.example.dev"], [keyInput, "mgp_test_key_4321"],
			[screen.getByLabelText("Gateway URL override for MacBook Pro"), "http://127.0.0.1:3425"],
		] as const) fireEvent.change(el, { target: { value } });
		expect(document.querySelector("[data-magpie-sticky-bar]")).not.toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Save & Sync All Nodes" }));

		await waitFor(() => expect(sentPuts).toHaveLength(1));
		expect(sentPuts[0]).toEqual({ baseUrl: "https://magpie.example.dev", apiKey: "mgp_test_key_4321", nodeOverrides: { "node-mac": { baseUrl: "http://127.0.0.1:3425" }, "node-linux": { baseUrl: null } } });
		await waitFor(() => expect(keyInput.value).toBe(""));
		expect([
			document.body.textContent?.includes("mgp_test_key_4321"), document.body.textContent?.includes("••••4321"),
			document.querySelector("[data-magpie-sync-summary]")?.textContent,
			document.querySelector("[data-magpie-node-status='node-mac']")?.getAttribute("aria-label"),
			document.querySelector("[data-magpie-node-status='node-linux']")?.getAttribute("aria-label"),
		]).toEqual([false, true, "1/2 synced", "Synced · rev #1 · 9 models", "Pending · syncs on connect"]);
		expect(onRefreshAllModels).toHaveBeenCalled();

		fireEvent.click(screen.getByRole("button", { name: "Clear & Disconnect" }));
		await waitFor(() => expect([deletedCount, urlInput.value]).toEqual([1, ""]));
		fireEvent.click(document.querySelector("[data-client-settings-nav='appearance']")!);
		fireEvent.click(await screen.findByRole("radio", { name: "Dark" }));
		expect([document.documentElement.dataset.theme, localStorage.getItem(THEME_STORAGE_KEY)]).toEqual(["dark", "dark"]);
	});

	it("shows unified Cloud readiness status, invalidates cloud models cache, and omits duplicate Cloud Magpie card", async () => {
		let state: MagpieSettingsResponse = {
			...emptySettings(0, []),
			cloudReady: false,
			cloudIssue: null,
		};

		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/health") {
				return jsonResponse({ ok: true, features: ["nodes", "cloud_conversations"], cloudCapabilities: ["messages"] });
			}
			if (url === "/api/v1/nodes") return jsonResponse({ items: [] });
			if (url.includes("/api/v1/settings/cloud-providers")) return jsonResponse({ vaultConfigured: true, revision: 0, updatedAt: null, providers: [] });
			if (url.includes("/api/v1/settings/cloud-mcp")) return jsonResponse({ vaultConfigured: true, revision: 0, updatedAt: null, servers: [] });
			if (url !== "/api/v1/settings/magpie") return jsonResponse({ projects: [], conflicts: [], candidates: [] });
			if (init?.method === "PUT") {
				const body = JSON.parse(String(init.body)) as { baseUrl?: string; apiKey?: string };
				const nextUrl = body.baseUrl ?? state.baseUrl;
				const nextHasKey = Boolean(body.apiKey) || state.hasApiKey;
				const isPublicHttps = Boolean(nextUrl?.startsWith("https://"));
				state = {
					...state,
					configured: Boolean(nextUrl || nextHasKey),
					revision: state.revision + 1,
					baseUrl: nextUrl ?? null,
					hasApiKey: nextHasKey,
					keyHint: body.apiKey ? `••••${body.apiKey.slice(-4)}` : state.keyHint,
					cloudReady: isPublicHttps && nextHasKey,
					cloudIssue: isPublicHttps ? (nextHasKey ? null : "An API key is required for Cloud Conversations.") : "Cloud URL must use https://.",
					updatedAt: Date.now(),
				};
			} else if (init?.method === "DELETE") {
				state = { ...emptySettings(state.revision + 1, []), cloudReady: false, cloudIssue: null };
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

		const urlInput = (await screen.findByLabelText("Default Gateway URL")) as HTMLInputElement;
		const keyInput = screen.getByLabelText("API Key") as HTMLInputElement;

		// Local loopback URL -> Nodes only + Cloud hint
		fireEvent.change(urlInput, { target: { value: "http://127.0.0.1:3425" } });
		fireEvent.change(keyInput, { target: { value: "mgp_local_1234" } });
		fireEvent.click(screen.getByRole("button", { name: "Save & Sync" }));

		await waitFor(() => expect(document.querySelector("[data-magpie-cloud-status='nodes-only']")).not.toBeNull());
		expect(document.querySelector("[data-magpie-cloud-hint]")?.textContent).toContain("Cloud URL must use https://.");
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: CLOUD_MODELS_KEY });

		// Switch to public HTTPS URL -> Cloud ready
		fireEvent.change(urlInput, { target: { value: "https://magpie.example.dev" } });
		fireEvent.click(screen.getByRole("button", { name: "Save & Sync" }));
		await waitFor(() => expect(document.querySelector("[data-magpie-cloud-status='ready']")).not.toBeNull());
		expect(document.querySelector("[data-magpie-cloud-hint]")).toBeNull();
		expect(document.querySelector("[data-cloud-magpie-settings]")).toBeNull();

		// Disconnect clears both and invalidates cloud models cache
		invalidateSpy.mockClear();
		fireEvent.click(screen.getByRole("button", { name: "Clear & Disconnect" }));
		await waitFor(() => expect(urlInput.value).toBe(""));
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: CLOUD_MODELS_KEY });
	});
});

describe("ModelPickerPopover empty unconfigured CTA", () => {
	it("shows Configure Magpie & Models CTA when 0 providers are configured", async () => {
		const onConnectProvider = vi.fn();
		render(<ModelPickerPopover providers={[{ providerId: "anthropic", name: "Anthropic", configured: false, models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }] }]} canManageProviders onConnectProvider={onConnectProvider} onSelect={vi.fn()} preferences={{ favorites: [], recents: [] }} />);
		fireEvent.click(screen.getByRole("button", { name: "Select model" }));
		fireEvent.click(await screen.findByRole("button", { name: /Configure Magpie & Models/ }));
		expect(onConnectProvider).toHaveBeenCalledWith("magpie");
	});
});
