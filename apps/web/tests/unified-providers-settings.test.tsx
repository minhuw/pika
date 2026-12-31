import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CLOUD_MODELS_KEY, CLOUD_QUOTA_KEY } from "../src/cloud/useCloudConversations";
import { NodesSettingsSection } from "../src/components/settings/NodesSettingsSection";
import {
	mapProviderEntryToEditable,
	normalizeProviderApi,
	PROVIDERS_SETTINGS_KEY,
	serializeProvidersForSave,
	UnifiedProvidersSection,
} from "../src/components/settings/UnifiedProvidersSection";
import { ApiContext, PikaApi } from "../src/lib/api";
import { HEALTH_KEY } from "../src/lib/relay";
import type { ProviderNodeSyncView, ProviderSettingsEntry, ProvidersSettingsResponse, PutProviderInput } from "../src/lib/types";
import { NodeRequestError } from "../src/nodes/channel";
import { ClientSettingsView } from "../src/nodes/chrome/ClientSettingsView";
import type { NodesClient } from "../src/nodes/client";
import { nodeCrypto } from "./support/fakeNode";
import { renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { jsonResponse, makeNodeView } from "./support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);

function makeNodeSync(overrides: Partial<ProviderNodeSyncView> = {}): ProviderNodeSyncView {
	return {
		nodeId: "node-mac",
		name: "MacBook Pro",
		online: true,
		cloudAgentV1: true,
		syncedRevision: 2,
		snapshotRev: 2,
		pairingGen: 1,
		syncedAt: 1_798_000_000_000,
		providerCount: 2,
		modelCount: 14,
		error: null,
		...overrides,
	};
}

function makeProvider(overrides: Partial<ProviderSettingsEntry> = {}): ProviderSettingsEntry {
	return {
		id: "magpie",
		name: "Magpie",
		kind: "magpie",
		api: "openai-completions",
		baseUrl: "https://magpie.example.com",
		hasApiKey: true,
		keyHint: "••••4321",
		enabled: true,
		cloudReady: true,
		cloudIssue: null,
		headers: {},
		models: [],
		updatedAt: 1_798_000_000_000,
		...overrides,
	};
}

function makeResponse(overrides: Partial<ProvidersSettingsResponse> = {}): ProvidersSettingsResponse {
	return {
		vaultConfigured: true,
		revision: 0,
		snapshotRev: 0,
		updatedAt: null,
		providers: [],
		nodes: [],
		...overrides,
	};
}

function renderSection(fetchImpl: typeof fetch, props: Partial<React.ComponentProps<typeof UnifiedProvidersSection>> = {}) {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const api = new PikaApi("/", fetchImpl);
	const view = render(
		<ApiContext.Provider value={api}>
			<QueryClientProvider client={qc}>
				<UnifiedProvidersSection {...props} />
			</QueryClientProvider>
		</ApiContext.Provider>,
	);
	return { ...view, qc };
}

describe("UnifiedProvidersSection — GET /api/v1/settings/providers render", () => {
	it("renders empty state, vaultConfigured=false warning, and empty nodes message", async () => {
		const fetchImpl: typeof fetch = async (input) => {
			if (String(input).includes("/api/v1/settings/providers")) {
				return jsonResponse(makeResponse({ vaultConfigured: false, revision: 0, snapshotRev: 0 }));
			}
			return jsonResponse({});
		};

		renderSection(fetchImpl);
		await waitFor(() => expect(q("[data-providers-empty]")).not.toBeNull());
		expect(q("[data-providers-vault-warning]")?.textContent).toContain("PIKA_VAULT_KEY is not configured");
		expect(q("[data-providers-snapshot-rev]")?.textContent).toBe("0");
		expect(q("[data-providers-nodes-empty]")).not.toBeNull();
		expect(q("[data-providers-clear]")).toBeNull();
	});

	it("shows the credential-sharing scope before Save & Sync in the form and dirty save bar", async () => {
		const initial = makeResponse({
			vaultConfigured: true,
			revision: 1,
			snapshotRev: 1,
			providers: [makeProvider()],
		});
		renderSection(async () => jsonResponse(initial));
		await waitFor(() => expect(q("[data-provider-row='magpie']")).not.toBeNull());
		expect(q("[data-providers-save]")?.textContent).toContain("Save & Sync");
		expect(q("[data-providers-sharing-scope]")?.textContent).toContain("Cloud Vault");
		expect(q("[data-providers-sharing-scope]")?.textContent).toContain("every paired node");

		fireEvent.change(q<HTMLInputElement>("[data-provider-name='0']")!, { target: { value: "Magpie Renamed" } });
		await waitFor(() => expect(q("[data-providers-save-bar] [data-providers-sharing-scope]")).not.toBeNull());
		expect(q("[data-providers-save-bar] [data-providers-sharing-scope]")?.textContent).toContain("Cloud Vault");
		expect(q("[data-providers-save-bar] [data-providers-sharing-scope]")?.textContent).toContain("every paired node");
	});

	it("renders populated Magpie + Direct providers, cloudReady vs cloudIssue, and read-only node sync status including < 0.11.0 cloudAgentV1=false", async () => {
		const payload = makeResponse({
			vaultConfigured: true,
			revision: 3,
			snapshotRev: 3,
			updatedAt: 1_798_000_000_000,
			providers: [
				makeProvider({
					id: "magpie",
					name: "Magpie Cloud",
					kind: "magpie",
					baseUrl: "https://magpie.example.com",
					hasApiKey: true,
					keyHint: "••••9001",
					cloudReady: true,
					cloudIssue: null,
				}),
				makeProvider({
					id: "ollama",
					name: "Local Ollama",
					kind: "direct",
					api: "openai-codex-responses",
					baseUrl: "http://127.0.0.1:11434/v1",
					hasApiKey: false,
					keyHint: null,
					cloudReady: false,
					cloudIssue: "Cloud URLs must use https://.",
					models: [{ id: "qwen3-coder:32b", name: "Qwen3 Coder 32B" }],
				}),
			],
			nodes: [
				makeNodeSync({
					nodeId: "n-synced",
					name: "Studio Mac",
					online: true,
					cloudAgentV1: true,
					syncedRevision: 3,
					snapshotRev: 3,
					providerCount: 2,
					modelCount: 18,
				}),
				makeNodeSync({
					nodeId: "n-legacy",
					name: "Old Linux Box",
					online: true,
					cloudAgentV1: false,
					syncedRevision: null,
					snapshotRev: null,
					providerCount: null,
					modelCount: null,
				}),
				makeNodeSync({
					nodeId: "n-offline",
					name: "Travel Laptop",
					online: false,
					cloudAgentV1: false,
					syncedRevision: 2,
					snapshotRev: 2,
					providerCount: 1,
					modelCount: 6,
				}),
				makeNodeSync({
					nodeId: "n-err",
					name: "Broken Host",
					online: true,
					cloudAgentV1: true,
					syncedRevision: 2,
					snapshotRev: 2,
					error: "snapshot disk full",
				}),
			],
		});

		renderSection(async () => jsonResponse(payload));

		await waitFor(() => expect(q("[data-provider-row='magpie']")).not.toBeNull());
		expect(q("[data-providers-snapshot-rev]")?.textContent).toBe("3");
		expect(q("[data-provider-row='magpie'] [data-provider-cloud-status='ready']")?.textContent).toBe("Cloud ready");
		expect(q("[data-provider-row='ollama'] [data-provider-cloud-status='nodes-only']")?.textContent).toBe("Nodes only");
		expect(q("[data-provider-cloud-issue='ollama']")?.textContent).toContain("Cloud URLs must use https://.");
		// Unknown server API protocol preserved verbatim!
		expect(q("[data-provider-api='1']")?.textContent).toContain("openai-codex-responses");
		// Portable model chip rendered
		expect(q("[data-provider-model-chip='qwen3-coder:32b']")).not.toBeNull();

		// Read-only fleet node snapshot sync table
		const nodesSync = q("[data-providers-nodes-sync]")!;
		expect(nodesSync.querySelectorAll("input, select, textarea")).toHaveLength(0);
		expect(q("[data-provider-node-status='n-synced']")?.textContent).toContain("Up to date");
		expect(q("[data-provider-node-status='n-synced']")?.textContent).toContain("2 providers, 18 models");
		expect(q("[data-provider-node-needs-upgrade='n-legacy']")?.textContent).toBe("Needs upgrade");
		expect(q("[data-provider-node-status='n-legacy']")?.textContent).toContain("Needs upgrade");
		expect(q("[data-provider-node-status='n-offline']")?.textContent).toContain("Waiting");
		expect(q("[data-provider-node-status='n-err']")?.textContent).toContain("snapshot disk full");
	});
});

describe("UnifiedProvidersSection — PUT & DELETE CRUD, validation, origin-change guards, and errors", () => {
	it("adds Magpie + Direct providers with models, edits, toggles enabled & clearApiKey, saves via PUT, invalidates caches, and clears all via DELETE", async () => {
		let state = makeResponse({
			revision: 0,
			snapshotRev: 0,
			nodes: [
				makeNodeSync({
					nodeId: "n1",
					name: "Studio Mac",
					online: true,
					cloudAgentV1: true,
					syncedRevision: null,
					snapshotRev: null,
					providerCount: null,
					modelCount: null,
				}),
			],
		});
		const puts: PutProviderInput[][] = [];
		let deletes = 0;

		const fetchImpl: typeof fetch = async (input, init) => {
			if (!String(input).includes("/api/v1/settings/providers")) return jsonResponse({});
			const method = init?.method ?? "GET";
			if (method === "PUT") {
				const body = JSON.parse(String(init?.body)) as { providers: PutProviderInput[] };
				puts.push(body.providers);
				const nextRev = state.revision + 1;
				state = {
					vaultConfigured: true,
					revision: nextRev,
					snapshotRev: nextRev,
					updatedAt: 1_798_000_100_000,
					providers: body.providers.map((p) => {
						const prev = state.providers.find((x) => x.id === p.id);
						const hasApiKey = p.clearApiKey ? false : Boolean(p.apiKey) || Boolean(prev?.hasApiKey);
						const keyHint = p.clearApiKey ? null : p.apiKey ? `••••${p.apiKey.slice(-4)}` : (prev?.keyHint ?? null);
						const isHttps = Boolean(p.baseUrl?.startsWith("https://"));
						const cloudReady = Boolean(p.enabled !== false && isHttps && hasApiKey);
						return {
							id: p.id,
							name: p.name ?? null,
							kind: p.kind ?? "direct",
							api: p.api ?? "openai-completions",
							baseUrl: p.baseUrl ?? "",
							hasApiKey,
							keyHint,
							enabled: p.enabled !== false,
							cloudReady,
							cloudIssue: cloudReady ? null : "Requires HTTPS + API key",
							headers: p.headers ?? {},
							models: p.models ?? [],
							...(p.contextWindow !== undefined ? { contextWindow: p.contextWindow } : {}),
							...(p.maxTokens !== undefined ? { maxTokens: p.maxTokens } : {}),
							updatedAt: 1_798_000_100_000,
						};
					}),
					nodes: state.nodes.map((n) => ({
						...n,
						syncedRevision: nextRev,
						snapshotRev: nextRev,
						providerCount: body.providers.length,
						modelCount: 12,
					})),
				};
				return jsonResponse(state);
			}
			if (method === "DELETE") {
				deletes += 1;
				const nextRev = state.revision + 1;
				state = makeResponse({ revision: nextRev, snapshotRev: nextRev, nodes: state.nodes });
				return jsonResponse(state);
			}
			return jsonResponse(state);
		};

		const onSynced = vi.fn();
		const onFeedback = vi.fn();
		const { qc } = renderSection(fetchImpl, { onSynced, onFeedback });
		const invalidateSpy = vi.spyOn(qc, "invalidateQueries");

		await waitFor(() => expect(q("[data-providers-empty]")).not.toBeNull());

		// 1) Add Magpie Gateway + Direct provider + portable model
		fireEvent.click(q("[data-provider-add-magpie]")!);
		fireEvent.change(q("[data-provider-url='0']")!, { target: { value: "https://magpie.example.com/v1" } });
		fireEvent.change(q("[data-provider-key='0']")!, { target: { value: "mgp_secret_key_8899" } });

		fireEvent.click(q("[data-provider-add-direct]")!);
		fireEvent.change(q("[data-provider-id='1']")!, { target: { value: "anthropic" } });
		fireEvent.change(q("[data-provider-name='1']")!, { target: { value: "Anthropic Direct" } });
		fireEvent.change(q("[data-provider-url='1']")!, { target: { value: "https://api.anthropic.com" } });
		fireEvent.change(q("[data-provider-key='1']")!, { target: { value: "sk-ant-7766" } });
		fireEvent.click(q("[data-provider-limits-toggle='1']")!);
		fireEvent.change(q("[data-provider-context-window='1']")!, { target: { value: "200000" } });
		fireEvent.change(q("[data-provider-max-tokens='1']")!, { target: { value: "8192" } });

		// Select anthropic-messages protocol
		const apiTrigger = q("[data-provider-api='1']")!;
		fireEvent.click(apiTrigger);
		const anthropicOpt = await screen.findByRole("option", { name: "Anthropic Messages" });
		fireEvent.pointerDown(anthropicOpt);
		fireEvent.click(anthropicOpt);

		// Add portable model
		fireEvent.click(q("[data-provider-models-toggle='1']")!);
		fireEvent.change(q("[data-provider-model-id-input='1']")!, { target: { value: "claude-sonnet-4-5" } });
		fireEvent.change(q("[data-provider-model-name-input='1']")!, { target: { value: "Claude Sonnet 4.5" } });
		fireEvent.click(q("[data-provider-model-add='1']")!);
		expect(q("[data-provider-model-chip='claude-sonnet-4-5']")).not.toBeNull();

		// Sticky bar shows and submits PUT
		expect(q("[data-providers-save-bar]")).not.toBeNull();
		fireEvent.click(q("[data-providers-save-bar][data-providers-save] button[type='submit']")!);

		await waitFor(() => expect(puts).toHaveLength(1));
		expect(puts[0]).toEqual([
			{
				id: "magpie",
				name: "Magpie",
				kind: "magpie",
				api: "openai-completions",
				baseUrl: "https://magpie.example.com",
				apiKey: "mgp_secret_key_8899",
				enabled: true,
			},
			{
				id: "anthropic",
				name: "Anthropic Direct",
				kind: "direct",
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
				apiKey: "sk-ant-7766",
				enabled: true,
				models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
				contextWindow: 200_000,
				maxTokens: 8_192,
			},
		]);

		// Write-only API key never remains in DOM; masked hint shown; caches invalidated
		await waitFor(() => expect((q("[data-provider-key='0']") as HTMLInputElement).value).toBe(""));
		expect(document.body.textContent).not.toContain("mgp_secret_key_8899");
		expect(document.body.textContent).toContain("••••8899");
		expect(document.body.textContent).toContain("••••7766");
		expect(onSynced).toHaveBeenCalled();
		expect(onFeedback).toHaveBeenCalledWith(expect.stringContaining("Saved"));
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: PROVIDERS_SETTINGS_KEY });
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: HEALTH_KEY });
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: CLOUD_MODELS_KEY });
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: CLOUD_QUOTA_KEY });

		// 2) Toggle enabled=false on anthropic & toggle clearApiKey on magpie
		fireEvent.click(q("[data-provider-clear-key='0']")!);
		fireEvent.click(q("[data-provider-enabled='1']")!);
		fireEvent.click(q("[data-providers-save-bar][data-providers-save] button[type='submit']")!);

		await waitFor(() => expect(puts).toHaveLength(2));
		expect(puts[1]![0]).toMatchObject({ id: "magpie", clearApiKey: true });
		expect("apiKey" in puts[1]![0]!).toBe(false);
		expect(puts[1]![1]).toMatchObject({ id: "anthropic", enabled: false });

		// 3) Clear All via confirmation calls DELETE /api/v1/settings/providers
		fireEvent.click(q("[data-providers-clear]")!);
		expect(q("[data-providers-clear-confirm]")).not.toBeNull();
		fireEvent.click(q("[data-providers-confirm-clear]")!);

		await waitFor(() => expect(deletes).toBe(1));
		await waitFor(() => expect(q("[data-providers-empty]")).not.toBeNull());
		expect(q("[data-providers-snapshot-rev]")?.textContent).toBe("3");
	});

	it("validates slug grammar, reserved magpie id, model limits, origin-change API key & header guards, and surfaces server errors loudly", async () => {
		// Pure helper validation checks
		expect(normalizeProviderApi("openai-responses")).toBe("openai-responses");
		expect(normalizeProviderApi("custom-proto-v2")).toBe("custom-proto-v2");
		expect(normalizeProviderApi(undefined)).toBe("openai-completions");

		const baseRow = mapProviderEntryToEditable(
			makeProvider({
				id: "oai",
				name: "OpenAI",
				kind: "direct",
				api: "openai-responses",
				baseUrl: "https://api.openai.com/v1",
				hasApiKey: true,
				keyHint: "••••5555",
				headers: { "OpenAI-Organization": "org-1" },
			}),
		);

		// Invalid provider IDs rejected; server-valid AGENT_IDENT provider IDs (uppercase, `:`, `/`, >64 chars) accepted
		expect(serializeProvidersForSave([{ ...baseRow, id: "Bad ID!" }])).toMatchObject({ ok: false });
		expect(serializeProvidersForSave([{ ...baseRow, id: "bad..id" }])).toMatchObject({ ok: false });
		expect(serializeProvidersForSave([{ ...baseRow, id: "MyGateway:us-east/v1" }])).toMatchObject({ ok: true });
		expect(serializeProvidersForSave([{ ...baseRow, id: `Gw_${"a".repeat(80)}` }])).toMatchObject({ ok: true });
		// Reserved "magpie" with kind="direct" rejected
		expect(serializeProvidersForSave([{ ...baseRow, id: "magpie", kind: "direct" }])).toMatchObject({
			ok: false,
			error: expect.stringMatching(/reserved for Magpie Gateway/i),
		});
		// Invalid contextWindow/maxTokens rejected
		expect(serializeProvidersForSave([{ ...baseRow, contextWindowText: "8192", maxTokensText: "8192" }])).toMatchObject({
			ok: false,
			error: expect.stringMatching(/smaller than context window/i),
		});
		// Same-origin path edit preserves API key & headers
		const sameOrigin = serializeProvidersForSave([{ ...baseRow, baseUrl: "https://api.openai.com/v2" }]);
		expect(sameOrigin.ok).toBe(true);
		if (sameOrigin.ok) {
			expect(sameOrigin.payload[0]!.headers).toEqual({ "OpenAI-Organization": "org-1" });
		}
		// Origin change without new API key or clearApiKey rejected
		expect(serializeProvidersForSave([{ ...baseRow, baseUrl: "https://proxy.other.example.com/v1" }])).toMatchObject({
			ok: false,
			error: expect.stringMatching(/origin changed.*API key/i),
		});
		// Origin change with new API key but unconfirmed headers rejected
		expect(serializeProvidersForSave([{ ...baseRow, baseUrl: "https://proxy.other.example.com/v1", apiKey: "sk-new" }])).toMatchObject({
			ok: false,
			error: expect.stringMatching(/origin changed.*custom headers/i),
		});
		// Origin change with cleared headers succeeds and omits headers
		const clearedHeaders = serializeProvidersForSave([
			{ ...baseRow, baseUrl: "https://proxy.other.example.com/v1", apiKey: "sk-new", headersCleared: true },
		]);
		expect(clearedHeaders.ok).toBe(true);
		if (clearedHeaders.ok) {
			expect(clearedHeaders.payload[0]!.headers).toBeUndefined();
		}

		// Rendered UI test for origin-change header guard + server error role="alert"
		const initial = makeResponse({
			revision: 1,
			snapshotRev: 1,
			providers: [
				makeProvider({
					id: "oai",
					name: "OpenAI",
					kind: "direct",
					api: "openai-responses",
					baseUrl: "https://api.openai.com/v1",
					hasApiKey: true,
					keyHint: "••••5555",
					headers: { "X-Org": "acme" },
				}),
			],
		});
		const putCalls: unknown[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			if (!String(input).includes("/api/v1/settings/providers")) return jsonResponse({});
			if (init?.method === "PUT") {
				putCalls.push(JSON.parse(String(init.body)));
				return jsonResponse({ error: "vault_not_configured", message: "PIKA_VAULT_KEY is missing on server." }, 503);
			}
			return jsonResponse(initial);
		};

		renderSection(fetchImpl);
		await waitFor(() => expect(q("[data-provider-headers-preserved='0']")).not.toBeNull());

		// Change origin + enter new key, without handling headers -> blocked locally
		fireEvent.change(q("[data-provider-url='0']")!, { target: { value: "https://proxy.other.example.com/v1" } });
		fireEvent.change(q("[data-provider-key='0']")!, { target: { value: "sk-new-origin" } });
		fireEvent.click(q("[data-providers-save-bar][data-providers-save] button[type='submit']")!);
		const localAlert = await screen.findByRole("alert");
		expect(localAlert.textContent).toMatch(/origin changed.*custom headers/i);
		expect(putCalls).toHaveLength(0);

		// Confirm keeping headers for new origin -> hits PUT and surfaces server 503 loudly via role="alert"
		fireEvent.click(q("[data-provider-confirm-headers='0']")!);
		fireEvent.click(q("[data-providers-save-bar][data-providers-save] button[type='submit']")!);
		await waitFor(() => expect(putCalls).toHaveLength(1));
		expect((await screen.findByRole("alert")).textContent).toContain("PIKA_VAULT_KEY is missing on server.");
		// Local unsaved state stays intact on server error
		expect(q("[data-providers-save-bar]")).not.toBeNull();
	});
});

describe("Zero per-node provider overrides & zero legacy cloud/bot feature toggles", () => {
	it("ClientSettingsView (models tab) renders UnifiedProvidersSection with ZERO per-node overrides or legacy feature toggles", async () => {
		const nodeView = makeNodeView("n1", [], { name: "Studio Mac", capabilities: ["terminal", "files", "agent"] });
		const snap = { status: "open" as const, nodes: [nodeView] };
		const mockClient = {
			subscribe: () => () => {},
			getSnapshot: () => snap,
			hasCapability: () => false,
			channel: () => ({}),
			clientRole: () => "admin",
		} as unknown as NodesClient;

		const fetchImpl: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("/api/health")) {
				return jsonResponse({ ok: true, version: "0.11.0", basePath: "/", features: ["nodes", "cloud_conversations"] });
			}
			if (url.includes("/api/v1/settings/providers")) {
				return jsonResponse(makeResponse({ revision: 1, snapshotRev: 1, providers: [makeProvider()] }));
			}
			if (url.includes("/api/v1/settings/cloud-mcp")) {
				return jsonResponse({ vaultConfigured: true, revision: 0, updatedAt: null, servers: [] });
			}
			return jsonResponse({});
		};

		renderWithApi(
			<ClientSettingsView
				section="models"
				onSelectSection={() => {}}
				onClose={() => {}}
				initialDirectProvidersNodeId="n1"
				workspace={{ client: mockClient, nodes: [nodeView] }}
			/>,
			fetchImpl,
			"/settings/models",
		);

		await waitFor(() => expect(q("[data-unified-providers-section]")).not.toBeNull());
		await waitFor(() => expect(q("[data-cloud-mcp-settings]")).not.toBeNull());

		// Zero per-node override or legacy vault:cloud_providers / vault:magpie_cloud UI
		expect(q("[data-direct-providers-section]")).toBeNull();
		expect(q("[data-models-panel]")).toBeNull();
		expect(q("[data-toggle-node-providers]")).toBeNull();
		expect(q("[data-provider-login]")).toBeNull();
		expect(q("[data-cloud-magpie-settings]")).toBeNull();
		expect(q("[data-cloud-providers-settings]")).toBeNull();

		// Zero legacy cloud_conv_enabled or bots_enabled feature toggles
		expect(document.body.textContent).not.toContain("cloud_conv_enabled");
		expect(document.body.textContent).not.toContain("bots_enabled");
		expect(q("[data-cloud-conv-enabled]")).toBeNull();
		expect(q("[data-bots-enabled]")).toBeNull();
	});

	it("NodesSettingsSection removes Direct model providers disclosure while keeping NeedsUpgradeBanner and NodeCloudControlPanel intact", async () => {
		const server = createFakeServer({
			password: "secret",
			authenticated: true,
			nodes: [
				{
					id: "node-old",
					name: "Legacy Mac",
					online: true,
					readAccess: false,
					cloudAgentV1: false,
					cloudAgentCapability: "unsupported",
					host: "legacy.local",
					lastSeenAt: "2026-12-01T10:00:00Z",
				},
			],
		});
		const oldView = {
			...makeNodeView("node-old", [], { name: "Legacy Mac", capabilities: ["terminal", "agent"] }),
			cloudPresence: { cloudAgentCapability: "unsupported" as const, cloudAgentV1: false, capabilities: ["terminal", "agent"] },
		};
		const oldSnap = { status: "open" as const, nodes: [oldView] };
		const mockClient = {
			subscribe: () => () => {},
			getSnapshot: () => oldSnap,
			channel: () => ({}),
			clientRole: () => "admin",
			hasCapability: () => false,
			identityFingerprint: () => "aa".repeat(32),
			identitySpki: () => undefined,
			identitySpkiBytes: () => undefined,
			onEvent: () => () => {},
			listClients: vi.fn(async () => ({ clients: [], pending: [] })),
			nodeCloudControlStatus: vi.fn(async () => undefined),
			nodeUpgradeStatus: vi.fn(async () => undefined),
		} as unknown as NodesClient;

		renderWithApi(
			<NodesSettingsSection workspace={{ client: mockClient, nodes: [oldView] }} selectedNodeId="node-old" />,
			server.fetch,
			"/settings/nodes/node-old",
		);

		await waitFor(() => expect(q("[data-node-detail='node-old']")).not.toBeNull());
		// Per-node Direct model providers disclosure is completely gone
		expect(q("[data-toggle-node-providers]")).toBeNull();
		expect(q("[data-node-providers-container]")).toBeNull();
		expect(q("[data-models-panel]")).toBeNull();
		expect(q("[data-node-providers-sync-note]")).toBeNull();

		// Commit 1's NeedsUpgradeBanner and NodeCloudControlPanel disclosure remain intact!
		expect(q("[data-needs-upgrade-banner]")).not.toBeNull();
		const cloudToggle = q("[data-toggle-node-cloud-control]")!;
		expect(cloudToggle).not.toBeNull();
		fireEvent.click(cloudToggle);
		await waitFor(() => expect(q("[data-node-cloud-control='node-old']")).not.toBeNull());
	});
});

describe("QA regression (#11) — non-clipping provider hints & clean Magpie quota empty state", () => {
	it("renders full-width Base URL & API Key fields with concise non-clipping placeholders, wrapped hints, and grid model row", async () => {
		const initial = makeResponse({
			revision: 1,
			snapshotRev: 1,
			providers: [
				makeProvider({
					id: "qa-local",
					name: "QA Edited",
					kind: "direct",
					baseUrl: "http://127.0.0.1:46185/v1",
					hasApiKey: true,
					keyHint: "••••only",
					models: [{ id: "qa-model" }],
				}),
			],
		});
		renderSection(async () => jsonResponse(initial));

		await waitFor(() => expect(q("[data-provider-row='qa-local']")).not.toBeNull());

		// Saved Direct provider: Base URL and API Key span full width (`sm:col-span-2`)
		const savedUrlInput = q<HTMLInputElement>("[data-provider-url='0']")!;
		const savedKeyInput = q<HTMLInputElement>("[data-provider-key='0']")!;
		expect(savedUrlInput.closest(".sm\\:col-span-2")).not.toBeNull();
		expect(savedKeyInput.closest(".sm\\:col-span-2")).not.toBeNull();
		expect(savedUrlInput.placeholder).toBe("https://api.openai.com/v1");
		expect(q("[data-provider-url-hint='0']")).toBeNull();
		expect(savedKeyInput.placeholder).toBe("Leave blank to keep saved key");
		expect(q("[data-provider-key-hint='0']")?.textContent).toContain("••••only");

		// Portable models row uses responsive grid with concise model ID placeholder
		const addRow = q("[data-provider-model-add-row='0']")!;
		expect(addRow.className).toContain("grid");
		const modelIdInput = q<HTMLInputElement>("[data-provider-model-id-input='0']")!;
		expect(modelIdInput.placeholder).toBe("e.g. claude-sonnet-4-5");

		// Adding a new Direct provider also shows concise placeholders and non-clipped hints
		fireEvent.click(q("[data-provider-add-direct]")!);
		const newUrlInput = q<HTMLInputElement>("[data-provider-url='1']")!;
		const newKeyInput = q<HTMLInputElement>("[data-provider-key='1']")!;
		expect(newUrlInput.placeholder).toBe("https://api.openai.com/v1");
		expect(newKeyInput.placeholder).toBe("sk-...");
		expect(q("[data-provider-url-hint='1']")).toBeNull();
		expect(q("[data-provider-key-hint='1']")?.textContent).toMatch(/local/i);
	});

	it("does NOT show a failed Magpie quota error banner on a clean tenant or direct-only tenant, and fetches once Magpie is configured", async () => {
		let providersState = makeResponse({ revision: 0, snapshotRev: 0, providers: [] });
		const nodeView = makeNodeView("n1", [], {
			name: "QA Mac",
			capabilities: ["terminal", "files", "agent", "magpie-quota"],
		});
		const snap = { status: "open" as const, nodes: [nodeView] };
		const fetchMagpieQuota = vi.fn(async () => {
			throw new NodeRequestError({
				code: "quota_unavailable",
				message: "Magpie quotas request failed; check gateway availability, API credentials, and sharing permissions.",
			});
		});
		const mockClient = {
			subscribe: () => () => {},
			getSnapshot: () => snap,
			hasCapability: (_id: string, cap: string) => cap === "magpie-quota",
			peekMagpieQuota: () => undefined,
			fetchMagpieQuota,
			channel: () => ({}),
			clientRole: () => "admin",
		} as unknown as NodesClient;

		const fetchImpl: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("/api/health")) {
				return jsonResponse({ ok: true, version: "0.11.0", basePath: "/", features: ["nodes"] });
			}
			if (url.includes("/api/v1/settings/providers")) {
				return jsonResponse(providersState);
			}
			return jsonResponse({});
		};

		// 1) Clean tenant with 0 providers: calm unconfigured state, ZERO fetchMagpieQuota calls, ZERO error banner
		const { unmount } = renderWithApi(
			<ClientSettingsView
				section="models"
				onSelectSection={() => {}}
				onClose={() => {}}
				workspace={{ client: mockClient, nodes: [nodeView] }}
			/>,
			fetchImpl,
			"/settings/models",
		);

		await waitFor(() => expect(q("[data-magpie-quota-unconfigured]")).not.toBeNull());
		expect(q("[data-magpie-quota-error]")).toBeNull();
		expect(q<HTMLButtonElement>("[data-magpie-quota-refresh]")?.disabled).toBe(true);
		expect(fetchMagpieQuota).not.toHaveBeenCalled();
		unmount();

		// 2) Direct-only tenant (no Magpie configured): still calm unconfigured, ZERO fetchMagpieQuota calls
		providersState = makeResponse({
			revision: 1,
			snapshotRev: 1,
			providers: [makeProvider({ id: "qa-local", name: "QA Local", kind: "direct", baseUrl: "http://127.0.0.1:46185/v1" })],
		});
		const { unmount: unmountDirect } = renderWithApi(
			<ClientSettingsView
				section="models"
				onSelectSection={() => {}}
				onClose={() => {}}
				workspace={{ client: mockClient, nodes: [nodeView] }}
			/>,
			fetchImpl,
			"/settings/models",
		);

		await waitFor(() => expect(q("[data-magpie-quota-unconfigured]")).not.toBeNull());
		expect(q("[data-magpie-quota-error]")).toBeNull();
		expect(fetchMagpieQuota).not.toHaveBeenCalled();
		unmountDirect();

		// 3) Configured Magpie provider: DOES query quota and reports real failure if gateway fails
		providersState = makeResponse({
			revision: 2,
			snapshotRev: 2,
			providers: [makeProvider({ id: "magpie", name: "Magpie", kind: "magpie", enabled: true })],
		});
		renderWithApi(
			<ClientSettingsView
				section="models"
				onSelectSection={() => {}}
				onClose={() => {}}
				workspace={{ client: mockClient, nodes: [nodeView] }}
			/>,
			fetchImpl,
			"/settings/models",
		);

		await waitFor(() => expect(q("[data-magpie-quota-error]")).not.toBeNull());
		expect(fetchMagpieQuota).toHaveBeenCalledTimes(1);
	});
});

describe("Astra 6.3 regressions — docked SaveBar & model chip overflow", () => {
	it("docks Save/Discard in the settings pane footer slot outside the scroll root (P1-2)", async () => {
		const initial = makeResponse({
			revision: 1,
			snapshotRev: 1,
			providers: [
				makeProvider({ id: "qa-local", name: "QA Local", kind: "direct", baseUrl: "https://api.openai.com/v1", hasApiKey: true }),
			],
		});
		renderWithApi(
			<ClientSettingsView section="models" onSelectSection={() => {}} onClose={() => {}} />,
			async () => jsonResponse(initial),
			"/settings/models",
		);
		await waitFor(() => expect(q("[data-provider-row='qa-local']")).not.toBeNull());

		// Pane layout: a flex column whose scroll child (flex-1, the only overflow-y-auto)
		// sits above the shrink-0 footer slot; the bar never lives inside the scroll child.
		const pane = q("[data-client-settings-canvas]");
		const scrollChild = q(".overflow-y-auto", pane!);
		const footerSlot = q("[data-settings-footer-slot]");
		expect(pane).not.toBeNull();
		expect(scrollChild).not.toBeNull();
		expect(footerSlot).not.toBeNull();
		expect(scrollChild?.contains(footerSlot)).toBe(false);
		expect(footerSlot?.parentElement).toBe(pane);
		expect(footerSlot?.className).toContain("shrink-0");

		// Dirty the form: the SaveBar appears inside the footer slot, never inside the scroll root.
		fireEvent.change(q<HTMLInputElement>("[data-provider-name='0']")!, { target: { value: "QA Renamed" } });
		await waitFor(() => expect(q("[data-providers-save-bar]", footerSlot!)).not.toBeNull());
		expect(q("[data-providers-save-bar]", scrollChild!)).toBeNull();
		expect(q("[data-providers-save]", footerSlot!)?.textContent).toContain("Save & Sync");
		expect(within(footerSlot!).getByRole("button", { name: "Discard" })).not.toBeNull();
	});

	it("keeps a 48-character model ID chip truncated with Remove visible (P1-3)", async () => {
		const longId = "m".repeat(48);
		const initial = makeResponse({
			revision: 1,
			snapshotRev: 1,
			providers: [
				makeProvider({
					id: "qa-models",
					name: "QA Models",
					kind: "direct",
					baseUrl: "http://127.0.0.1:46185/v1",
					models: [{ id: longId }],
				}),
			],
		});
		renderSection(async () => jsonResponse(initial));
		await waitFor(() => expect(q(`[data-provider-model-chip='${longId}']`)).not.toBeNull());

		const chip = q(`[data-provider-model-chip='${longId}']`)!;
		// Models block is full width, outside the two-column field grid.
		const modelsBlock = chip.closest("[data-provider-models]")!;
		expect(modelsBlock.className).toContain("w-full");
		expect(chip.closest(".sm:grid-cols-2")).toBeNull();
		// Chip text truncates inside a capped chip; Remove stays shrink-0 and visible.
		expect(chip.className).toContain("max-w-full");
		expect(chip.className).toContain("min-w-0");
		const remove = q(`[data-provider-model-remove='${longId}']`, chip)!;
		expect(remove).not.toBeNull();
		expect(remove.className).toContain("shrink-0");
	});
});
