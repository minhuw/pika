import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MagpieSettingsResponse } from "../src/lib/api";
import { THEME_STORAGE_KEY } from "../src/lib/theme";
import { ModelPickerPopover } from "../src/nodes/workspace/ModelPickerPopover";
import { SettingsPage } from "../src/pages/Settings";
import { renderWithApi } from "./support/render";

const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
	localStorage.removeItem(THEME_STORAGE_KEY);
	delete document.documentElement.dataset.theme;
});

describe("SettingsPage & MagpieSettingsSection", () => {
	it("loads, saves with per-node URL override, clears API key input, and disconnects Magpie", async () => {
		let state: MagpieSettingsResponse = {
			vaultConfigured: true,
			configured: false,
			revision: 0,
			baseUrl: null,
			hasApiKey: false,
			keyHint: null,
			nodeOverrides: {},
			updatedAt: null,
			nodes: [
				{
					nodeId: "node-mac",
					name: "MacBook Pro",
					online: true,
					overrideBaseUrl: null,
					syncedRevision: null,
					syncedAt: null,
					modelCount: null,
					effectiveBaseUrl: null,
					error: null,
				},
				{
					nodeId: "node-linux",
					name: "Build Box",
					online: false,
					overrideBaseUrl: null,
					syncedRevision: null,
					syncedAt: null,
					modelCount: null,
					effectiveBaseUrl: null,
					error: null,
				},
			],
		};

		const sentPuts: unknown[] = [];
		let deletedCount = 0;
		const onRefreshAllModels = vi.fn();

		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/v1/settings/magpie") {
				if (init?.method === "PUT") {
					const body = JSON.parse(String(init.body)) as {
						baseUrl?: string;
						apiKey?: string;
						nodeOverrides?: Record<string, { baseUrl: string | null }>;
					};
					sentPuts.push(body);
					state = {
						...state,
						configured: true,
						revision: state.revision + 1,
						baseUrl: body.baseUrl ?? state.baseUrl,
						hasApiKey: Boolean(body.apiKey) || state.hasApiKey,
						keyHint: body.apiKey ? `••••${body.apiKey.slice(-4)}` : state.keyHint,
						nodeOverrides: body.nodeOverrides?.["node-mac"]?.baseUrl
							? { "node-mac": { baseUrl: body.nodeOverrides["node-mac"].baseUrl } }
							: {},
						updatedAt: Date.now(),
						nodes: state.nodes.map((n) => ({
							...n,
							overrideBaseUrl: body.nodeOverrides?.[n.nodeId]?.baseUrl ?? null,
							...(n.nodeId === "node-mac" ? { syncedRevision: state.revision + 1, modelCount: 9 } : {}),
						})),
					};
					return json(state);
				}
				if (init?.method === "DELETE") {
					deletedCount += 1;
					state = {
						...state,
						configured: false,
						revision: state.revision + 1,
						baseUrl: null,
						hasApiKey: false,
						keyHint: null,
						nodeOverrides: {},
						nodes: state.nodes.map((n) => ({ ...n, overrideBaseUrl: null, syncedRevision: null, modelCount: null })),
					};
					return json(state);
				}
				return json(state);
			}
			if (url === "/api/v1/nodes") {
				return json({ items: [] });
			}
			return json({ projects: [], conflicts: [], candidates: [] });
		};

		renderWithApi(<SettingsPage initialTab="models" workspace={{ onRefreshAllModels }} />, fetchImpl);

		const urlInput = (await screen.findByLabelText("Default Gateway URL")) as HTMLInputElement;
		const keyInput = screen.getByLabelText("API Key") as HTMLInputElement;
		// Per-node URL overrides start collapsed; expand to edit per-node overrides.
		fireEvent.click(document.querySelector("[data-magpie-overrides-toggle]")!);
		const macOverride = screen.getByLabelText("Gateway URL override for MacBook Pro") as HTMLInputElement;

		fireEvent.change(urlInput, { target: { value: "https://magpie.example.dev" } });
		fireEvent.change(keyInput, { target: { value: "mgp_test_key_4321" } });
		fireEvent.change(macOverride, { target: { value: "http://127.0.0.1:3425" } });
		// Dirty state reveals the floating unsaved-changes bar.
		expect(document.querySelector("[data-magpie-sticky-bar]")).not.toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Save & Sync All Nodes" }));

		await waitFor(() => expect(sentPuts).toHaveLength(1));
		expect(sentPuts[0]).toEqual({
			baseUrl: "https://magpie.example.dev",
			apiKey: "mgp_test_key_4321",
			nodeOverrides: {
				"node-mac": { baseUrl: "http://127.0.0.1:3425" },
				"node-linux": { baseUrl: null },
			},
		});

		// Password input is immediately cleared after save; hint is shown, never plaintext key
		await waitFor(() => expect(keyInput.value).toBe(""));
		expect(document.body.textContent).not.toContain("mgp_test_key_4321");
		expect(document.body.textContent).toContain("••••4321");
		expect(document.querySelector("[data-magpie-sync-summary]")?.textContent).toBe("1/2 synced");
		expect(document.querySelector("[data-magpie-node-status='node-mac']")?.getAttribute("aria-label")).toBe("Synced · rev #1 · 9 models");
		expect(document.querySelector("[data-magpie-node-status='node-linux']")?.getAttribute("aria-label")).toBe("Pending · syncs on connect");
		expect(onRefreshAllModels).toHaveBeenCalled();

		// Disconnect clears vault state
		fireEvent.click(screen.getByRole("button", { name: "Clear & Disconnect" }));
		await waitFor(() => expect(deletedCount).toBe(1));
		await waitFor(() => expect(urlInput.value).toBe(""));

		// General section switches theme immediately
		fireEvent.click(document.querySelector("[data-client-settings-nav='general']")!);
		fireEvent.click(await screen.findByRole("radio", { name: "Dark" }));
		expect(document.documentElement.dataset.theme).toBe("dark");
		expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
	});
});

describe("ModelPickerPopover empty unconfigured CTA", () => {
	it("shows Configure Magpie & Models CTA when 0 providers are configured", async () => {
		const onConnectProvider = vi.fn();
		const onSelect = vi.fn();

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
				onSelect={onSelect}
				preferences={{ favorites: [], recents: [] }}
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Select model" }));
		const cta = await screen.findByRole("button", { name: /Configure Magpie & Models/ });
		fireEvent.click(cta);
		expect(onConnectProvider).toHaveBeenCalledWith("magpie");
	});
});
