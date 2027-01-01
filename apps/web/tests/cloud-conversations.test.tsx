import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CloudConversationCanvas, resolveCloudDraftModel } from "../src/cloud/CloudConversationCanvas";
import {
	availableInputContextWindow,
	CLOUD_IDLE_WIRE_BUDGET_BYTES,
	CLOUD_IMAGE_TOKEN_COST_ESTIMATE,
	CLOUD_MAX_IMAGE_BASE64_BYTES,
	CLOUD_QUEUED_WIRE_BUDGET_BYTES,
	deriveCloudMaxTokens,
	downscaleCloudImage,
	estimateCloudMessageWireBytes,
	estimateCloudPromptTokens,
	estimateCloudSendBudget,
} from "../src/cloud/imageDownscaler";
import type { CloudConversationsController } from "../src/cloud/useCloudConversations";
import { canContinueCloudStatus, isActiveCloudStatus, useCloudConversations } from "../src/cloud/useCloudConversations";
import {
	CloudMcpSettingsSection,
	mapCloudMcpServerToEditable,
	serializeCloudMcpServersForSave,
} from "../src/components/settings/CloudSettingsSections";
import { PublishingDataSection } from "../src/components/settings/SettingsSections";
import {
	mapProviderEntryToEditable,
	normalizeProviderApi,
	serializeProvidersForSave,
	UnifiedProvidersSection,
} from "../src/components/settings/UnifiedProvidersSection";
import { ApiContext, ApiError, PikaApi } from "../src/lib/api";
import {
	CLOUD_NODE_ID,
	CloudApiClient,
	type CloudConversationDetail,
	type CloudConversationSummary,
	type CloudMessageEntry,
	cloudApiSupportsServiceTier,
	computeCloudExportSha256,
	createSseParser,
	extractCloudSessionActiveError,
	extractLiveStreamFromSnapshot,
	isValidCloudRequestId,
	mapCloudStatusToAgentRunState,
	normalizeCloudMessageEntry,
	sanitizeCloudModelMetaHints,
	toWellFormedString,
	validateCloudHttpsOrigin,
	validateCloudProviderModelLimits,
	verifyCloudExportResult,
} from "../src/lib/cloud";
import { deviceLabel, isCloudDevice } from "../src/lib/devices";
import {
	canSealCloudConversations,
	cloudCapabilitiesOf,
	cloudModeOf,
	HEALTH_KEY,
	hasCloudCapability,
	hasCloudConversationsFeature,
	hasWorkspaceFeature,
	invalidateHealthOnDegradedStatus,
	isCloudDrainMode,
} from "../src/lib/relay";
import { StreamingSha256 } from "../src/lib/sha256";
import type { CloudCapability, CloudMode, Health, SessionSummary } from "../src/lib/types";
import { buildNodesSnapshot, createNodeEntry } from "../src/nodes/client/trust";
import { LearnedSlashCommandsStore } from "../src/nodes/slash-commands";
import { NodeSocket } from "../src/nodes/socket";
import { ConversationsSidebar } from "../src/nodes/workspace/ConversationsView";
import { saveLastSelection } from "../src/nodes/workspace/modelPreferences";
import { CloudRuntimeBadge, SessionManageActions } from "../src/session/manage";
import { makeController, makeConversation } from "./support/cloud";
import { firstRender, preloadWorkspace, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

function LocationEcho() {
	const loc = useLocation();
	return <output data-testid="loc">{`${loc.pathname}${loc.search}`}</output>;
}

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------
// 1. Health negotiation, cache invalidation, & CloudApiClient contracts

describe("RFC-010 health negotiation and CloudApiClient", () => {
	it("parses cloud_conversations feature, granular cloudCapabilities, and invalidates /api/health on 404/503", async () => {
		const health: Health = {
			ok: true,
			version: "0.4.1",
			basePath: "/",
			features: ["cloud_conversations"],
			cloudCapabilities: ["messages", "sse", "memory", "web", "images"],
		};
		expect(hasCloudConversationsFeature(health)).toBe(true);
		expect(hasWorkspaceFeature(health)).toBe(true);
		expect(hasCloudCapability(health, "images")).toBe(true);
		expect(hasCloudCapability(health, "drain")).toBe(false);
		expect(cloudCapabilitiesOf(health).size).toBe(5);
		expect(isCloudDevice(CLOUD_NODE_ID)).toBe(true);
		expect(deviceLabel({ device: CLOUD_NODE_ID })).toBe("Cloud");
		expect(mapCloudStatusToAgentRunState("error")).toBe("interrupted");
		expect(mapCloudStatusToAgentRunState("paused")).toBe("interrupted");
		expect(mapCloudStatusToAgentRunState("running")).toBe("running");

		const qc = new QueryClient();
		const spy = vi.spyOn(qc, "invalidateQueries");
		expect(invalidateHealthOnDegradedStatus(qc, new ApiError(400, "bad_request"))).toBe(false);
		expect(spy).not.toHaveBeenCalled();
		expect(invalidateHealthOnDegradedStatus(qc, new ApiError(503, "cloud_conv_paused"))).toBe(true);
		expect(spy).toHaveBeenCalledWith({ queryKey: HEALTH_KEY });
		expect(invalidateHealthOnDegradedStatus(qc, new ApiError(404, "not_found"))).toBe(true);
	});

	it("enforces strict HTTPS public origin validation and origin-bound API key requirement", async () => {
		expect(validateCloudHttpsOrigin("http://magpie.example.com").ok).toBe(false);
		expect(validateCloudHttpsOrigin("https://localhost:8443").ok).toBe(false);
		expect(validateCloudHttpsOrigin("https://127.0.0.1").ok).toBe(false);
		expect(validateCloudHttpsOrigin("https://user:pass@magpie.example.com").ok).toBe(false);
		expect(validateCloudHttpsOrigin("https://service.local").ok).toBe(false);
		expect(validateCloudHttpsOrigin("https://magpie.example.com/v1/")).toEqual({
			ok: true,
			normalized: "https://magpie.example.com",
			origin: "https://magpie.example.com",
		});

		const calls: Array<{ url: string; method: string; body?: string; headers: Headers }> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			calls.push({
				url,
				method: init?.method ?? "GET",
				body: typeof init?.body === "string" ? init.body : undefined,
				headers: new Headers(init?.headers),
			});
			return jsonResponse(200, {
				vaultConfigured: true,
				configured: true,
				revision: 2,
				baseUrl: "https://magpie.example.com",
				hasApiKey: true,
				keyHint: "…9a2f",
				updatedAt: 1_798_000_000_000,
			});
		};
		const client = new CloudApiClient(new PikaApi("/", mockFetch));

		// Missing API key on initial create must reject before hitting network.
		await expect(
			client.saveMagpieCloudSettings({ baseUrl: "https://magpie.example.com" }, { currentBaseUrl: null, hasExistingKey: false }),
		).rejects.toThrow(/API key is required/i);
		expect(calls).toHaveLength(0);

		// Changing origin without a new API key must also reject.
		await expect(
			client.saveMagpieCloudSettings(
				{ baseUrl: "https://other.example.com" },
				{ currentBaseUrl: "https://magpie.example.com", hasExistingKey: true },
			),
		).rejects.toThrow(/API key is required/i);
		expect(calls).toHaveLength(0);

		// Keeping the same origin with existing key succeeds.
		await client.saveMagpieCloudSettings(
			{ baseUrl: "https://magpie.example.com/v1" },
			{ currentBaseUrl: "https://magpie.example.com", hasExistingKey: true },
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]!.method).toBe("PUT");
		expect(calls[0]!.url).toContain("/api/v1/settings/magpie-cloud");
	});

	it("sends Idempotency-Key on create, parses X-Pika-Export-* headers, enforces message/requestId guards, and invalidates health on 503", async () => {
		const degraded = vi.fn();
		const seen: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			seen.push({ url, method, headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : undefined });
			if (url.includes("/export")) {
				return new Response('{"type":"session"}\n{"type":"message"}\n', {
					status: 200,
					headers: {
						"Content-Type": "application/x-ndjson",
						"X-Pika-Export-Sealed-Entry-Id": "12",
						"X-Pika-Export-Count": "2",
						"X-Pika-Export-Sha256": "deadbeef01",
						"X-Pika-Export-Incomplete": "0",
					},
				});
			}
			if (url.includes("/archive-repair")) {
				return jsonResponse(200, { id: "cc_1", sessionId: "sess-new", archiveEpoch: 2, repairState: "pending", archiveState: "pending" });
			}
			if (url.includes("/commands")) {
				return jsonResponse(503, { error: "cloud_conv_paused", message: "Paused" });
			}
			if (method === "POST" && url.endsWith("/cloud/conversations")) {
				return jsonResponse(201, makeConversation({ id: "cc_1" }));
			}
			return jsonResponse(200, { items: [makeConversation({ id: "cc_1" })], nextCursor: null });
		};

		const client = new CloudApiClient(new PikaApi("/", mockFetch), { onDegradedStatus: degraded });
		await client.listConversations({ order: "id", limit: 25 });
		expect(seen[0]!.url).toContain("order=id");

		await client.createConversation({ name: "Hello", model: "claude-sonnet-5-5" }, { idempotencyKey: "idem_test_1" });
		expect(seen[1]!.headers.get("Idempotency-Key")).toBe("idem_test_1");

		const exp = await client.exportConversation("cc_1");
		const expectedNdjson = '{"type":"session"}\n{"type":"message"}\n';
		expect(exp.ndjson).toBeUndefined();
		expect(exp.blob).toBeInstanceOf(Blob);
		expect(await exp.blob!.text()).toBe(expectedNdjson);
		expect(exp.computedSha256).toBe(await computeCloudExportSha256(expectedNdjson));
		expect(exp.byteLength).toBe(new TextEncoder().encode(expectedNdjson).byteLength);
		expect(exp).toMatchObject({
			sealedEntryId: 12,
			count: 2,
			sha256: "deadbeef01",
			incomplete: false,
		});

		const repair = await client.repairArchive("cc_1");
		expect(repair.archiveEpoch).toBe(2);

		await expect(client.listMessages("cc_1", { beforeEntry: 5, afterEntry: 1 })).rejects.toThrow(/mutually exclusive/i);
		expect(isValidCloudRequestId("resume:1")).toBe(false);
		expect(isValidCloudRequestId("compaction:1")).toBe(false);
		expect(isValidCloudRequestId("req_abc-123")).toBe(true);
		expect(toWellFormedString("hi\uD800world")).toBe("hi\uFFFDworld");

		await expect(client.sendCommand("cc_1", { type: "continue" })).rejects.toThrow();
		expect(degraded).toHaveBeenCalledTimes(1);
	});

	it("serializes continueFrom into the actual createConversation POST body", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			if (method === "POST" && url.endsWith("/cloud/conversations")) {
				bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return jsonResponse(201, makeConversation({ id: "cc_new", botId: "bot_1", ownerKind: "bot_persistent" }));
			}
			return jsonResponse(200, {});
		};
		const client = new CloudApiClient(new PikaApi("/", mockFetch));
		await client.createConversation(
			{
				ownerKind: "bot_persistent",
				botId: "bot_1",
				continueFrom: "cc_old",
				provider: "openai",
				model: "gpt-in-chat",
				thinking: "high",
				serviceTier: "fast",
				language: "de",
				projectId: "proj_1",
				tools: { memory: true, web: false, mcp: false },
			},
			{ idempotencyKey: "idem_cf" },
		);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toEqual({
			ownerKind: "bot_persistent",
			botId: "bot_1",
			continueFrom: "cc_old",
			provider: "openai",
			model: "gpt-in-chat",
			thinking: "high",
			serviceTier: "fast",
			language: "de",
			projectId: "proj_1",
			tools: { memory: true, web: false, mcp: false },
		});
	});

	it("handles SSE snapshotTruncated, resync_required, idle_close + wake, and bounded polling fallback when sse is absent", async () => {
		const frames: Array<{ event: string; data: unknown }> = [];
		const parser = createSseParser((frame) => frames.push({ event: frame.event, data: frame.data }));
		parser.push('event: snapshot\ndata: {"snapshotTruncated":true}\n\nevent: idle_close\ndata: {"reason":"idle"}\n\n');
		expect(frames).toEqual([
			{ event: "snapshot", data: { snapshotTruncated: true } },
			{ event: "idle_close", data: { reason: "idle" } },
		]);

		// Bounded polling fallback when sseSupported = false
		vi.useFakeTimers();
		const onResync = vi.fn();
		const modes: string[] = [];
		const client = new CloudApiClient(new PikaApi("/", vi.fn()));
		const sub = client.subscribeEvents("cc_poll", {
			sseSupported: false,
			getAfterEntry: () => 5,
			isActiveRun: () => true,
			onEvent: vi.fn(),
			onResync,
			onModeChange: (m) => modes.push(m),
			activePollMs: 1_000,
			idlePollMs: 5_000,
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(modes).toContain("polling");
		expect(onResync).toHaveBeenCalledWith("poll");
		sub.close();
		expect(modes.at(-1)).toBe("closed");

		// SSE stream idle_close -> dormant -> wake() rehydrates & reconnects
		vi.useRealTimers();
		let fetchCount = 0;
		const sseFetch: typeof fetch = async (input) => {
			fetchCount++;
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			expect(url).toContain("/api/v1/cloud/conversations/cc_sse/events");
			expect(url).toContain("afterEntry=7");
			const payload =
				fetchCount === 1
					? 'event: snapshot\ndata: {"snapshotTruncated":true}\n\nevent: idle_close\ndata: {}\n\n'
					: 'event: resync_required\ndata: {"reason":"overflow"}\n\n';
			return new Response(payload, { status: 200, headers: { "Content-Type": "text/event-stream" } });
		};
		const sseModes: string[] = [];
		const resyncReasons: string[] = [];
		const sseClient = new CloudApiClient(new PikaApi("/", sseFetch));
		const sseSub = sseClient.subscribeEvents("cc_sse", {
			sseSupported: true,
			getAfterEntry: () => 7,
			isActiveRun: () => false,
			onEvent: vi.fn(),
			onResync: (reason) => {
				resyncReasons.push(reason);
			},
			onModeChange: (m) => sseModes.push(m),
		});
		await waitFor(() => expect(sseModes).toContain("dormant"));
		expect(resyncReasons).toContain("snapshot_truncated");

		sseSub.wake("cloud_conv_status");
		await waitFor(() => expect(resyncReasons).toContain("resync_required"));
		expect(resyncReasons).toContain("wake");
		sseSub.close();
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 2. NodesClient physical node isolation & CloudBrowser WS `cloud_conv_status`

describe("RFC-010 physical node isolation and CloudBrowser WS wakeup", () => {
	it("never exposes __cloud__ in buildNodesSnapshot and forwards cloud_conv_status over zero-node WS", () => {
		const entries = new Map([
			[
				CLOUD_NODE_ID,
				{
					...createNodeEntry(),
					pin: { node: CLOUD_NODE_ID, name: "Cloud", publicKey: "k", fingerprint: "fp-cloud", pinnedAt: 1 },
				},
			],
			["mac-1", createNodeEntry()],
		]);
		const fakeSocket = {
			status: "connecting" as const,
			nodesReceived: false,
			nodes: [
				{ id: CLOUD_NODE_ID, name: "Cloud", online: true },
				{ id: "mac-1", name: "MacBook", online: true },
			],
			cloudPresenceOf: () => undefined,
		} as unknown as NodeSocket;
		const snap = buildNodesSnapshot({
			socket: fakeSocket,
			status: "connecting",
			failure: undefined,
			fatalClose: undefined,
			identity: undefined,
			entries,
			getEntry: (id) => entries.get(id) ?? createNodeEntry(),
			getCapabilities: () => new Set(),
			learnedCommands: new LearnedSlashCommandsStore(),
		});
		expect(snap.nodes.map((n) => n.info.id)).toEqual(["mac-1"]);

		class FakeWs {
			static instances: FakeWs[] = [];
			readyState = 1;
			onopen: (() => void) | null = null;
			onmessage: ((ev: { data: string }) => void) | null = null;
			onclose: (() => void) | null = null;
			onerror: (() => void) | null = null;
			sent: string[] = [];
			constructor(public url: string) {
				FakeWs.instances.push(this);
			}
			send(data: string) {
				this.sent.push(data);
			}
			close() {
				this.readyState = 3;
			}
		}

		const socket = new NodeSocket("wss://pika.test/api/v1/node/connect", {
			create: (url) => new FakeWs(url),
		});
		const statuses: Array<{ conversationId: string; status: string }> = [];
		socket.onCloudConvStatus((ev) => statuses.push({ conversationId: ev.conversationId, status: ev.status }));
		const ws = FakeWs.instances[0]!;
		ws.onopen?.();
		ws.onmessage?.({ data: JSON.stringify({ type: "welcome", version: 2, maxFrameBytes: 1_048_576 }) });
		ws.onmessage?.({ data: JSON.stringify({ type: "nodes", items: [{ id: CLOUD_NODE_ID, name: "Cloud", online: true }] }) });
		expect(socket.nodes).toEqual([]);

		ws.onmessage?.({
			data: JSON.stringify({
				type: "cloud_conv_status",
				conversationId: "cc_42",
				status: "running",
				archiveState: "ok",
				updatedAt: 1_798_000_000_000,
			}),
		});
		expect(statuses).toEqual([{ conversationId: "cc_42", status: "running" }]);
		socket.dispose();
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 3. Stage 4 client-sized image downscaler

describe("Stage 4 client-sized image downscaler", () => {
	it("fast-paths compliant images, downscales oversized images under 512 KiB base64, and estimates idle vs queued wire budgets", async () => {
		const smallBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
		const smallFile = new File([smallBytes], "tiny.png", { type: "image/png" });
		const fast = await downscaleCloudImage(smallFile);
		expect(fast.downscaled).toBe(false);
		expect(fast.mimeType).toBe("image/png");
		expect(fast.encodedBase64Bytes).toBeLessThanOrEqual(CLOUD_MAX_IMAGE_BASE64_BYTES);

		// Oversized 600 KiB raw payload forces canvas downscale loop.
		const bigBytes = new Uint8Array(600 * 1024);
		const bigFile = new File([bigBytes], "huge.png", { type: "image/png" });
		const resized = await downscaleCloudImage(bigFile, {
			decode: async () => ({ width: 3200, height: 2400, source: {} as CanvasImageSource, cleanup: () => {} }),
			render: (_src, w, _h, mime, q) => {
				const len = w > 1280 || q > 0.7 ? CLOUD_MAX_IMAGE_BASE64_BYTES + 1024 : 2048;
				return `data:${mime};base64,${"A".repeat(len)}`;
			},
		});
		expect(resized.downscaled).toBe(true);
		expect(resized.encodedBase64Bytes).toBeLessThanOrEqual(CLOUD_MAX_IMAGE_BASE64_BYTES);
		expect(resized.width).toBeLessThanOrEqual(1280);

		const textFile = new File(["hello"], "note.txt", { type: "text/plain" });
		await expect(downscaleCloudImage(textFile)).rejects.toThrow(/Unsupported file type/i);

		const idleEst = estimateCloudMessageWireBytes("hello", [resized], false);
		expect(idleEst.limitBytes).toBe(CLOUD_IDLE_WIRE_BUDGET_BYTES);
		expect(idleEst.exceeds).toBe(false);

		const hugeQueued = estimateCloudMessageWireBytes("a".repeat(CLOUD_QUEUED_WIRE_BUDGET_BYTES), [], true);
		expect(hugeQueued.limitBytes).toBe(CLOUD_QUEUED_WIRE_BUDGET_BYTES);
		expect(hugeQueued.exceeds).toBe(true);
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 4. Zero-node Workspace gating, Sidebar, and CloudConversationCanvas UX

describe("Zero-node Workspace & Cloud Conversations UI", () => {
	beforeAll(preloadWorkspace, 60_000);

	function createZeroNodeCloudFetch(): typeof fetch {
		const fake = createFakeServer({ features: ["cloud_conversations"] });
		return async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/health") || url.endsWith("/api/health")) {
				return jsonResponse(200, {
					ok: true,
					version: "0.4.1",
					features: ["cloud_conversations"],
					cloudCapabilities: ["messages", "sse", "memory", "web", "images"],
				});
			}
			if (url.includes("/api/v1/cloud/conversations")) {
				return jsonResponse(200, { items: [makeConversation({ id: "cc_zero", name: "Zero-Node Thread" })], nextCursor: null });
			}
			if (url.includes("/api/v1/cloud/models")) {
				return jsonResponse(200, {
					providers: [
						{
							providerId: "magpie",
							name: "Cloud Magpie",
							configured: true,
							models: [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, contextWindow: 200_000 }],
						},
					],
				});
			}
			return fake.fetch(input, init);
		};
	}

	it("shows Workspace nav link when cloud_conversations is enabled without nodes", async () => {
		renderApp("/", createZeroNodeCloudFetch());
		const link = await screen.findByRole("link", { name: "Workspace" }, firstRender);
		expect(link.getAttribute("href")).toBe("/workspace");
	});

	it("opens Cloud Conversations directly on /workspace when cloud_conversations is enabled without nodes", async () => {
		renderApp("/workspace", createZeroNodeCloudFetch());
		await waitFor(() => expect(document.querySelector("[data-cloud-conversation-canvas]")).not.toBeNull(), firstRender);
		expect(screen.queryByText("Nodes are off on this server")).toBeNull();
		await screen.findByText("Zero-Node Thread", {}, firstRender);
	});

	it("renders Cloud Conversations sidebar section with status dots, desynced badge, sealed badge, and actions", () => {
		const onSelectCloud = vi.fn();
		const onNewCloud = vi.fn();
		const items: CloudConversationSummary[] = [
			makeConversation({ id: "cc_run", name: "Live Research", status: "running", pinned: true }),
			makeConversation({ id: "cc_desync", name: "Archive Drift", status: "idle", archiveState: "desynced" }),
			makeConversation({ id: "cc_sealed", name: "Exported Archive", status: "idle", lifecycleState: "sealed" }),
		];
		render(
			<ConversationsSidebar
				cloudEnabled
				conversations={items}
				selectedId="cc_run"
				onSelect={onSelectCloud}
				onNewConversation={onNewCloud}
				onTogglePin={vi.fn()}
				onArchive={vi.fn()}
				onDelete={vi.fn()}
				onRepairArchive={vi.fn()}
				onExport={vi.fn()}
			/>,
		);

		expect(document.querySelector("[data-conversations-section='cloud']")).toBeNull();
		expect(document.querySelector("[data-conversations-section='recents']")).not.toBeNull();
		expect(document.querySelector("[data-conversation-no-nodes]")).toBeNull();
		expect(document.querySelector("[data-cloud-row-desync='cc_desync']")).not.toBeNull();
		expect(document.querySelector("[data-cloud-row-sealed='cc_sealed']")).not.toBeNull();

		fireEvent.click(document.querySelector("[data-cloud-conversation-row='cc_desync']")!);
		expect(onSelectCloud).toHaveBeenCalledWith("cc_desync");

		fireEvent.click(document.querySelector("[data-new-conversation]")!);
		expect(onNewCloud).toHaveBeenCalled();
	});

	it("enforces irreversible private_memory vs external_tools lock, archive-repair, sealed read-only export, and Stage 4 images gating", () => {
		const repairArchive = vi.fn(async () => {});
		const exportConversation = vi.fn(async () => ({ ndjson: "", sealedEntryId: 2, count: 2, sha256: "abc", incomplete: false }));
		const messages: CloudMessageEntry[] = [
			{ id: 1, type: "message", message: { role: "user", content: "Summarize RFC-010" } },
			{
				id: 2,
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Checking section 4.3" },
						{ type: "text", text: "Here is the **RFC-010** summary." },
					],
				},
			},
		];

		// 1) private_memory latched + desynced archive
		const privateCtrl = makeController({
			activeDetail: makeConversation({
				dataAccessMode: "private_memory",
				archiveState: "desynced",
				tools: { memory: true, web: false, mcp: false },
			}),
			messages,
			repairArchive,
			exportConversation,
		});
		const { rerender } = render(<CloudConversationCanvas ctrl={privateCtrl} />);
		expect(document.querySelector("[data-cloud-access-lock]")).toBeNull();
		fireEvent.click(document.querySelector("[data-cloud-tools-trigger]")!);
		expect(document.querySelector<HTMLElement>("[data-cloud-tool='web']")!.getAttribute("data-locked")).toBe("true");
		expect(document.querySelector<HTMLButtonElement>("[data-cloud-tool='web']")!.getAttribute("data-locked")).toBe("true");
		expect(document.querySelector<HTMLElement>("[data-cloud-tool='mcp']")!.getAttribute("data-locked")).toBe("true");
		expect(document.querySelector<HTMLElement>("[data-cloud-tool='memory']")!.getAttribute("data-locked")).toBeNull();
		expect(document.querySelector("[data-cloud-tools-caption]")).toBeNull();
		expect(document.querySelector("[data-cloud-attach-image]")).not.toBeNull();

		fireEvent.click(document.querySelector("[data-cloud-archive-repair]")!);
		expect(repairArchive).toHaveBeenCalledWith("cc_01");

		// 2) external_tools latched without images capability
		const externalCtrl = makeController({
			capabilities: new Set<CloudCapability>(["messages", "sse", "memory", "web"]),
			activeDetail: makeConversation({
				dataAccessMode: "external_tools",
				tools: { memory: false, web: true, mcp: true },
			}),
			messages,
		});
		rerender(<CloudConversationCanvas ctrl={externalCtrl} />);
		expect(document.querySelector("[data-cloud-access-lock]")).toBeNull();
		expect(document.querySelector("[data-cloud-tools-trigger]")).not.toBeNull();
		if (!document.querySelector("[data-cloud-tool='memory']")) fireEvent.click(document.querySelector("[data-cloud-tools-trigger]")!);
		expect(document.querySelector<HTMLElement>("[data-cloud-tool='memory']")!.getAttribute("data-locked")).toBe("true");
		expect(document.querySelector<HTMLButtonElement>("[data-cloud-tool='memory']")!.getAttribute("data-locked")).toBe("true");
		expect(document.querySelector("[data-cloud-tools-caption]")).toBeNull();
		expect(document.querySelector("[data-cloud-attach-image]")).toBeNull();

		const externalLockedIdleCtrl = makeController({
			capabilities: new Set<CloudCapability>(["messages", "sse", "memory", "web"]),
			activeDetail: makeConversation({
				dataAccessMode: "external_tools",
				tools: { memory: false, web: false, mcp: false },
			}),
			messages,
		});
		rerender(<CloudConversationCanvas ctrl={externalLockedIdleCtrl} />);
		if (!document.querySelector("[data-cloud-tool='memory']")) fireEvent.click(document.querySelector("[data-cloud-tools-trigger]")!);
		expect(document.querySelector("[data-cloud-tools-caption]")).toBeNull();

		// 3) Sealed read-only state with Export NDJSON action
		const sealedCtrl = makeController({
			activeDetail: makeConversation({
				lifecycleState: "sealed",
				sealedEntryId: 2,
				sealedEntryCount: 2,
				sealedInboxCount: 0,
				sealedSha256: "abcdef1234567890",
			}),
			exportConversation,
		});
		rerender(<CloudConversationCanvas ctrl={sealedCtrl} />);
		expect(document.querySelector("[data-cloud-readonly-composer]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-composer-input]")).toBeNull();
		fireEvent.click(document.querySelector("[data-cloud-export]")!);
		expect(exportConversation).toHaveBeenCalledWith("cc_01");
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 5. Session Manager & 409 cloud_session_active conflict handling

describe("Session Manager Cloud badges, Resume routing, and 409 cloud_session_active", () => {
	const baseSession: SessionSummary = {
		id: "sess-cloud-1",
		project: "Conversations",
		cwd: "",
		device: CLOUD_NODE_ID,
		startedAt: "2026-12-22T00:00:00.000Z",
		lastAt: "2026-12-22T00:05:00.000Z",
		durationMs: 300_000,
		entryCount: 4,
		models: ["claude-sonnet-5-5"],
		tokens: { input: 100, output: 200, cacheRead: 0, cacheWrite: 0 },
		cost: 0.01,
		title: "Cloud Planning",
		childCount: 0,
		kind: "conversation",
		cloudConversationId: "cc_active_9",
	};

	it("renders CloudRuntimeBadge, routes Resume in Workspace to Cloud Conversation, and omits Resume when no cloudConversationId", async () => {
		const { rerender } = render(<CloudRuntimeBadge session={baseSession} />);
		expect(document.querySelector("[data-cloud-runtime-badge]")?.textContent).toBe("Cloud");
		rerender(<CloudRuntimeBadge session={{ device: "mac-studio" }} />);
		expect(document.querySelector("[data-cloud-runtime-badge]")).toBeNull();

		const qc = new QueryClient();
		const api = new PikaApi("/", async () => jsonResponse(200, {}));
		render(
			<ApiContext.Provider value={api}>
				<QueryClientProvider client={qc}>
					<MemoryRouter initialEntries={["/s/sess-cloud-1"]}>
						<Routes>
							<Route
								path="*"
								element={
									<>
										<SessionManageActions session={baseSession} />
										<LocationEcho />
									</>
								}
							/>
						</Routes>
					</MemoryRouter>
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		fireEvent.click(document.querySelector("[data-session-actions]")!);
		const resumeItem = await screen.findByText("Resume in Workspace");
		fireEvent.click(resumeItem);
		await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/workspace/cloud/cc_active_9"));

		cleanup();
		// Archived/unlinked cloud session (device === "__cloud__", no cloudConversationId) must omit Resume in Workspace.
		const unlinked: SessionSummary = { ...baseSession };
		delete unlinked.cloudConversationId;
		render(
			<ApiContext.Provider value={api}>
				<QueryClientProvider client={qc}>
					<MemoryRouter>
						<SessionManageActions session={unlinked} />
					</MemoryRouter>
				</QueryClientProvider>
			</ApiContext.Provider>,
		);
		fireEvent.click(document.querySelector("[data-session-actions]")!);
		expect(screen.queryByText("Resume in Workspace")).toBeNull();
	});

	it("handles 409 cloud_session_active on session delete and project delete with a direct Cloud Conversation link", async () => {
		const conflict = extractCloudSessionActiveError(
			new ApiError(409, "conflict", { code: "cloud_session_active", details: { conversationId: "cc_77" } }),
		);
		expect(conflict?.conversationId).toBe("cc_77");

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/deletion")) return jsonResponse(200, { deletedSessions: 1, deletedHerderRuns: 0 });
			if (init?.method === "DELETE") {
				return jsonResponse(409, {
					error: "cloud_session_active",
					code: "cloud_session_active",
					conversationId: "cc_77",
					message: "Active cloud session",
				});
			}
			if (url.includes("/settings/publishing")) {
				return jsonResponse(200, {
					projects: [
						{
							project: "Conversations",
							projectKey: "conv:default",
							published: false,
							sessions: 1,
							lastAt: "2026-12-22T00:00:00.000Z",
						},
					],
					conflicts: [],
				});
			}
			if (url.includes("/adopt-candidates")) return jsonResponse(200, { candidates: [] });
			return jsonResponse(200, {});
		};

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const api = new PikaApi("/", mockFetch);

		// 1) DeleteSessionDialog
		render(
			<ApiContext.Provider value={api}>
				<QueryClientProvider client={qc}>
					<MemoryRouter>
						<SessionManageActions session={baseSession} />
					</MemoryRouter>
				</QueryClientProvider>
			</ApiContext.Provider>,
		);
		fireEvent.click(document.querySelector("[data-session-actions]")!);
		fireEvent.click(await screen.findByText("Delete…"));
		const confirmBtn = await screen.findByRole("button", { name: /Delete 1 session/i });
		fireEvent.click(confirmBtn);

		const link = await waitFor(() => {
			const el = document.querySelector<HTMLAnchorElement>("[data-cloud-session-active-link]");
			if (!el) throw new Error("missing link");
			return el;
		});
		expect(link.getAttribute("href")).toBe("/workspace/cloud/cc_77");

		cleanup();

		// 2) DeleteProjectDialog in PublishingDataSection
		render(
			<ApiContext.Provider value={api}>
				<QueryClientProvider client={qc}>
					<MemoryRouter>
						<PublishingDataSection />
					</MemoryRouter>
				</QueryClientProvider>
			</ApiContext.Provider>,
		);
		const delProjBtn = await screen.findByRole("button", { name: /Delete project Conversations/i });
		fireEvent.click(delProjBtn);
		const confirmInput = await screen.findByLabelText(/Type Conversations to confirm/i);
		fireEvent.change(confirmInput, { target: { value: "Conversations" } });
		fireEvent.click(screen.getByRole("button", { name: "Delete project" }));

		const projLink = await waitFor(() => {
			const el = document.querySelector<HTMLAnchorElement>("[data-cloud-session-active-link]");
			if (!el) throw new Error("missing project conflict link");
			return el;
		});
		expect(projLink.getAttribute("href")).toBe("/workspace/cloud/cc_77");
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 6. Unified Model Providers + Remote Cloud MCP Settings UI

describe("Cloud Settings UI (Unified Model Providers + Remote Cloud MCP)", () => {
	it("saves unified Magpie + Direct providers via /api/v1/settings/providers, invalidates health, and supports Remote MCP CRUD", async () => {
		const calls: Array<{ method: string; url: string; body?: unknown }> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ method, url, body });

			if (url.includes("/settings/providers")) {
				if (method === "PUT") {
					return jsonResponse(200, {
						vaultConfigured: true,
						revision: 2,
						snapshotRev: 2,
						updatedAt: 1_798_000_000_000,
						providers: (body.providers as Array<Record<string, unknown>>).map((p) => ({
							...p,
							hasApiKey: true,
							keyHint: "…abcd",
							cloudReady: true,
							cloudIssue: null,
							headers: p.headers ?? {},
							models: p.models ?? [],
							updatedAt: 1_798_000_000_000,
						})),
						nodes: [],
					});
				}
				return jsonResponse(200, {
					vaultConfigured: true,
					revision: 1,
					snapshotRev: 1,
					updatedAt: 1_798_000_000_000,
					providers: [
						{
							id: "magpie",
							name: "Magpie",
							kind: "magpie",
							api: "openai-completions",
							baseUrl: "https://magpie-a.example.com",
							hasApiKey: true,
							keyHint: "…9999",
							enabled: true,
							cloudReady: true,
							cloudIssue: null,
							headers: {},
							models: [],
							updatedAt: 1_798_000_000_000,
						},
					],
					nodes: [],
				});
			}
			if (url.includes("/settings/cloud-mcp")) {
				if (method === "PUT") {
					return jsonResponse(200, {
						vaultConfigured: true,
						revision: 1,
						updatedAt: 1_798_000_000_000,
						servers: body.servers.map((s: Record<string, unknown>) => ({ ...s, hasAuthToken: Boolean(s.authToken), tokenHint: "…tok" })),
					});
				}
				return jsonResponse(200, { vaultConfigured: true, revision: 0, updatedAt: null, servers: [] });
			}
			return jsonResponse(200, {});
		};

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
		const api = new PikaApi("/", mockFetch);

		render(
			<ApiContext.Provider value={api}>
				<QueryClientProvider client={qc}>
					<UnifiedProvidersSection />
					<CloudMcpSettingsSection />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		// Unified Magpie loads from /api/v1/settings/providers
		await waitFor(() => expect(document.querySelector("[data-provider-row='magpie']")).not.toBeNull());

		// Changing origin without a new API key shows inline validation error and skips PUT
		fireEvent.change(document.querySelector("[data-provider-url='0']")!, { target: { value: "https://magpie-b.example.com" } });
		fireEvent.click(document.querySelector("[data-providers-save-bar][data-providers-save] button[type='submit']")!);
		expect((await screen.findByRole("alert")).textContent).toMatch(/origin changed.*API key/i);
		expect(calls.filter((c) => c.method === "PUT" && c.url.includes("settings/providers"))).toHaveLength(0);

		// Providing new API key + adding direct OpenRouter provider saves unified snapshot and invalidates /api/health
		fireEvent.change(document.querySelector("[data-provider-key='0']")!, { target: { value: "sk-cloud-1234" } });
		fireEvent.click(document.querySelector("[data-provider-add-direct]")!);
		fireEvent.change(document.querySelector("[data-provider-id='1']")!, { target: { value: "openrouter" } });
		fireEvent.change(document.querySelector("[data-provider-url='1']")!, { target: { value: "https://openrouter.ai/api/v1" } });
		fireEvent.change(document.querySelector("[data-provider-key='1']")!, { target: { value: "sk-or-1" } });
		const apiTrigger = document.querySelector("[data-provider-api='1']")!;
		fireEvent.click(apiTrigger);
		const anthropicOpt = await screen.findByRole("option", { name: "Anthropic Messages" });
		fireEvent.pointerDown(anthropicOpt);
		fireEvent.click(anthropicOpt);
		await waitFor(() => expect(apiTrigger.textContent).toContain("Anthropic Messages"));

		fireEvent.click(document.querySelector("[data-providers-save-bar][data-providers-save] button[type='submit']")!);
		await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.url.includes("settings/providers"))).toBe(true));
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: HEALTH_KEY });
		const providerPut = calls.find((c) => c.method === "PUT" && c.url.includes("settings/providers"));
		const providerBody = providerPut?.body as { providers?: Array<{ id: string; baseUrl: string; api: string }> } | undefined;
		expect(providerBody?.providers?.[1]).toMatchObject({
			id: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			api: "anthropic-messages",
		});

		// Stage 4 Remote Cloud MCP Servers (preserving query strings)
		fireEvent.click(document.querySelector("[data-cloud-mcp-toggle]")!);
		fireEvent.click(await waitFor(() => document.querySelector("[data-cloud-mcp-add]")!));
		fireEvent.change(document.querySelector("[data-cloud-mcp-id='0']")!, { target: { value: "linear" } });
		fireEvent.change(document.querySelector("[data-cloud-mcp-url='0']")!, {
			target: { value: "https://mcp.linear.app/sse?profile=readonly" },
		});
		fireEvent.click(document.querySelector("[data-cloud-mcp-save]")!);
		await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.url.includes("cloud-mcp"))).toBe(true));
		const mcpPut = calls.find((c) => c.method === "PUT" && c.url.includes("cloud-mcp"));
		const mcpBody = mcpPut?.body as { servers?: Array<{ url: string }> } | undefined;
		expect(mcpBody?.servers?.[0]?.url).toBe("https://mcp.linear.app/sse?profile=readonly");
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 7. Verifier cross-layer contract parity (P0 #1/#2/#3/#7, P1 #1/#5)

describe("RFC-010 verifier cross-layer contract parity", () => {
	it("enforces URL validator parity (non-443 ports, internal suffixes, provider paths, MCP query strings)", async () => {
		// Reject explicit non-443 ports; allow :443
		expect(validateCloudHttpsOrigin("https://api.example.com:8443").ok).toBe(false);
		expect(validateCloudHttpsOrigin("https://api.example.com:443")).toEqual({
			ok: true,
			normalized: "https://api.example.com",
			origin: "https://api.example.com",
		});

		// Reject all Rust cloud_auth.rs / Conv origin.ts private/internal host suffixes
		for (const bad of [
			"https://host.localdomain",
			"https://host.arpa",
			"https://host.lan",
			"https://host.intranet",
			"https://host.corp",
			"https://host.home",
			"https://host.local",
			"https://host.internal",
		]) {
			expect(validateCloudHttpsOrigin(bad, { allowPath: true, allowQuery: true }).ok, bad).toBe(false);
		}

		// Preserve Direct Provider paths (/v1, /api/v1, /v1beta)
		expect(validateCloudHttpsOrigin("https://api.openai.com/v1", { allowPath: true })).toEqual({
			ok: true,
			normalized: "https://api.openai.com/v1",
			origin: "https://api.openai.com",
		});
		expect(validateCloudHttpsOrigin("https://generativelanguage.googleapis.com/v1beta/", { allowPath: true })).toEqual({
			ok: true,
			normalized: "https://generativelanguage.googleapis.com/v1beta",
			origin: "https://generativelanguage.googleapis.com",
		});

		// Reject query params by default, allow & preserve query params with allowQuery, always reject fragments
		expect(validateCloudHttpsOrigin("https://mcp.example.com/v1?a=1", { allowPath: true }).ok).toBe(false);
		expect(validateCloudHttpsOrigin("https://mcp.example.com/v1?a=1", { allowPath: true, allowQuery: true })).toEqual({
			ok: true,
			normalized: "https://mcp.example.com/v1?a=1",
			origin: "https://mcp.example.com",
		});
		expect(validateCloudHttpsOrigin("https://mcp.example.com/v1?a=1#frag", { allowPath: true, allowQuery: true }).ok).toBe(false);
	});

	it("normalizes POST /messages 202+string submissionId, GET /messages raw pi-durable entries+pagination, and live snapshot extraction", async () => {
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (init?.method === "POST" && url.includes("/messages")) {
				return jsonResponse(202, {
					ok: true,
					accepted: true,
					submissionId: "99",
					requestId: "req_num_1",
					deduplicated: false,
					queued: true,
					status: "queued",
				});
			}
			if (url.includes("/messages")) {
				return jsonResponse(200, {
					conversationId: "cc_raw",
					entries: [
						{ id: 1, kind: "pi.user", model: [{ role: "user", content: "Hello raw entry" }], createdAt: 1000 },
						{
							id: 2,
							kind: "pi.assistant",
							model: [
								{
									role: "assistant",
									content: [
										{ type: "thinking", thinking: "Plan" },
										{ type: "text", text: "Raw reply" },
									],
								},
							],
							createdAt: 2000,
						},
						{ id: 3, kind: "pi.tool-result", model: [{ role: "toolResult", toolName: "memory_read", content: "found" }], createdAt: 3000 },
						{ id: 4, kind: "pi.compaction", data: { summary: "Compacted earlier turns" }, createdAt: 4000 },
					],
					hasMore: true,
					nextCursor: 1,
					order: "descending",
				});
			}
			return jsonResponse(200, {});
		};

		const client = new CloudApiClient(new PikaApi("/", mockFetch));
		const sent = await client.sendMessage("cc_raw", { requestId: "req_num_1", message: "Hi", delivery: "steer" });
		expect(sent).toMatchObject({ accepted: true, ok: true, submissionId: "99", requestId: "req_num_1", queued: true, status: "queued" });

		const page = await client.listMessages("cc_raw", { limit: 50 });
		expect(page.hasMoreBefore).toBe(true);
		expect(page.nextBeforeEntry).toBe(1);
		expect(page.items).toHaveLength(4);
		expect(page.items[0]).toMatchObject({ id: 1, type: "message", role: "user" });
		expect(page.items[1]).toMatchObject({ id: 2, type: "message", role: "assistant" });
		expect(page.items[2]).toMatchObject({ id: 3, type: "message", role: "toolResult" });
		expect(page.items[3]).toMatchObject({ id: 4, type: "compaction", summary: "Compacted earlier turns" });

		// Renders raw pi-durable entries directly in CloudConversationCanvas without blank output
		const rawEntry: CloudMessageEntry = normalizeCloudMessageEntry({
			id: 10,
			kind: "pi.assistant",
			model: [{ role: "assistant", content: [{ type: "text", text: "Rendered from pi-durable" }] }],
		})!;
		render(<CloudConversationCanvas ctrl={makeController({ messages: [rawEntry] })} />);
		expect(screen.getByText("Rendered from pi-durable")).toBeTruthy();

		// Extract live stream text/thinking from snapshot.live.generation.message.content fallback
		expect(
			extractLiveStreamFromSnapshot({
				live: {
					generation: {
						message: {
							content: [
								{ type: "thinking", thinking: "Deep thought" },
								{ type: "text", text: "Visible answer" },
							],
						},
					},
				},
			}),
		).toEqual({ text: "Visible answer", thinking: "Deep thought" });
	});

	it("passes includeSealed=true in useCloudConversations, routes SSE message_update kind=thinking_delta separately from text_delta, and ingests entry_appended", async () => {
		const requestedUrls: string[] = [];
		const sseBody = [
			'event: snapshot\ndata: {"live":{"generation":{"message":{"content":[{"type":"thinking","thinking":"Init thought"},{"type":"text","text":"Init "}]}}}}\n\n',
			'event: message_update\ndata: {"type":"message_update","kind":"thinking_delta","delta":" + more thought"}\n\n',
			'event: message_update\ndata: {"type":"message_update","kind":"text_delta","delta":"text"}\n\n',
			'event: message_update\ndata: {"type":"message_update","kind":"toolcall_start","delta":"should_not_leak"}\n\n',
			'event: entry_appended\ndata: {"type":"entry_appended","entry":{"id":5,"kind":"pi.user","model":[{"role":"user","content":"Appended user entry"}]}}\n\n',
			"event: idle_close\ndata: {}\n\n",
		].join("");

		const mockFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			requestedUrls.push(url);
			if (url.includes("/cloud/conversations?") || url.endsWith("/cloud/conversations")) {
				return jsonResponse(200, { items: [makeConversation({ id: "cc_live", status: "running" })], nextCursor: null });
			}
			if (url.includes("/cloud/models")) {
				return jsonResponse(200, { providers: [] });
			}
			if (url.includes("/events")) {
				return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
			}
			if (url.includes("/messages")) {
				return jsonResponse(200, { conversationId: "cc_live", entries: [], hasMore: false, nextCursor: null, order: "descending" });
			}
			if (url.includes("/cloud/conversations/cc_live")) {
				return jsonResponse(200, makeConversation({ id: "cc_live", status: "running" }));
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse", "memory", "web"]);
		let latestCtrl: CloudConversationsController | undefined;
		function Harness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_live",
			});
			latestCtrl = ctrl;
			return (
				<div>
					<output data-testid="stream-text">{ctrl.streaming.text}</output>
					<output data-testid="stream-thinking">{ctrl.streaming.thinking}</output>
					<output data-testid="msg-count">{ctrl.messages.length}</output>
				</div>
			);
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<Harness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		await waitFor(() => {
			expect(screen.getByTestId("msg-count").textContent).toBe("1");
		});
		// thinking_delta stayed in streaming.thinking and NEVER leaked into streaming.text; toolcall_start never leaked either!
		expect(screen.getByTestId("stream-thinking").textContent).toBe("Init thought + more thought");
		expect(screen.getByTestId("stream-text").textContent).toBe("Init text");
		expect(latestCtrl?.messages[0]).toMatchObject({ id: 5, role: "user" });
		// Verified P1 #1: listConversations explicitly requests includeSealed=true!
		expect(requestedUrls.some((u) => u.includes("/api/v1/cloud/conversations?") && u.includes("includeSealed=true"))).toBe(true);
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 8. RFC-010 Astra audit regressions (P0-01, P1-04, P2-02, P2-03, P2-04)

describe("RFC-010 Astra audit fixes (P0-01, P1-04, P2-02, P2-03, P2-04)", () => {
	it("P0-01: blocks sealed DELETE before verified export, on incomplete=true, and on client SHA-256 mismatch; passes exact verified receipt on DELETE", async () => {
		const validNdjson = '{"type":"pi_entry","entry":{"id":1}}\n{"type":"pi_entry","entry":{"id":2}}\n';
		const validSha = await computeCloudExportSha256(validNdjson);
		const wrongSha = "0".repeat(64);

		// Pure verifier unit checks
		expect(
			await verifyCloudExportResult(
				{ ndjson: validNdjson, sealedEntryId: 2, count: 2, sha256: validSha, incomplete: false },
				{ sealedEntryId: 2, sealedSha256: validSha, sealedEntryCount: 2, sealedInboxCount: 0 },
			),
		).toEqual({ verified: true, sealedEntryId: 2, sealedSha256: validSha, count: 2 });

		const incRes = await verifyCloudExportResult(
			{ ndjson: validNdjson, sealedEntryId: 2, count: 2, sha256: validSha, incomplete: true },
			{ sealedEntryId: 2, sealedSha256: validSha },
		);
		expect(incRes.verified).toBe(false);

		const mismatchRes = await verifyCloudExportResult(
			{ ndjson: `${validNdjson}tampered\n`, sealedEntryId: 2, count: 2, sha256: validSha, incomplete: false },
			{ sealedEntryId: 2, sealedSha256: validSha },
		);
		expect(mismatchRes.verified).toBe(false);

		const manifestMismatchRes = await verifyCloudExportResult(
			{ ndjson: validNdjson, sealedEntryId: 2, count: 2, sha256: validSha, incomplete: false },
			{ sealedEntryId: 9, sealedSha256: validSha },
		);
		expect(manifestMismatchRes.verified).toBe(false);

		// End-to-end controller + canvas flow
		const sealedConv = makeConversation({
			id: "cc_sealed_p0",
			name: "Decommission Target",
			lifecycleState: "sealed",
			sealedEntryId: 2,
			sealedEntryCount: 2,
			sealedInboxCount: 0,
			sealedSha256: validSha,
		});
		let exportAttempt = 0;
		const deleteUrls: string[] = [];

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			if (method === "DELETE" && url.includes("/cloud/conversations/cc_sealed_p0")) {
				deleteUrls.push(url);
				return jsonResponse(200, { ok: true });
			}
			if (url.includes("/export")) {
				exportAttempt++;
				if (exportAttempt === 1) {
					// Attempt 1: server flags X-Pika-Export-Incomplete: 1
					return new Response(validNdjson, {
						status: 200,
						headers: {
							"Content-Type": "application/x-ndjson",
							"X-Pika-Export-Sealed-Entry-Id": "2",
							"X-Pika-Export-Count": "2",
							"X-Pika-Export-Sha256": validSha,
							"X-Pika-Export-Incomplete": "1",
						},
					});
				}
				if (exportAttempt === 2) {
					// Attempt 2: client-computed SHA-256 does NOT match X-Pika-Export-Sha256
					return new Response('{"type":"pi_entry","entry":{"id":1,"corrupted":true}}\n', {
						status: 200,
						headers: {
							"Content-Type": "application/x-ndjson",
							"X-Pika-Export-Sealed-Entry-Id": "2",
							"X-Pika-Export-Count": "2",
							"X-Pika-Export-Sha256": validSha,
							"X-Pika-Export-Incomplete": "0",
						},
					});
				}
				// Attempt 3: complete, valid, client SHA-256 matches header & sealed manifest
				return new Response(validNdjson, {
					status: 200,
					headers: {
						"Content-Type": "application/x-ndjson",
						"X-Pika-Export-Sealed-Entry-Id": "2",
						"X-Pika-Export-Count": "2",
						"X-Pika-Export-Sha256": validSha,
						"X-Pika-Export-Incomplete": "0",
					},
				});
			}
			if (url.includes("/events")) {
				return new Response("event: idle_close\ndata: {}\n\n", {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			if (url.includes("/messages")) {
				return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			}
			if (url.includes("/cloud/conversations/cc_sealed_p0")) {
				return jsonResponse(200, sealedConv);
			}
			if (url.includes("/cloud/conversations")) {
				return jsonResponse(200, { items: [sealedConv], nextCursor: null });
			}
			if (url.includes("/cloud/models")) {
				return jsonResponse(200, { providers: [] });
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse", "drain"]);
		const cloudMode: CloudMode = { enabled: true, acceptNew: false, drainMode: true, pauseExec: false };
		let latestCtrl!: CloudConversationsController;

		function SealedHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				cloudMode,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_sealed_p0",
			});
			latestCtrl = ctrl;
			return <CloudConversationCanvas ctrl={ctrl} />;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<SealedHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		await waitFor(() => expect(document.querySelector("[data-cloud-sealed-banner]")).not.toBeNull());

		// 1) Before any export: readonly delete button is disabled and deleteConversation throws without sending DELETE
		const readonlyDelete = document.querySelector<HTMLButtonElement>("[data-cloud-readonly-delete]")!;
		expect(readonlyDelete.disabled).toBe(true);
		await expect(latestCtrl.deleteConversation(sealedConv)).rejects.toThrow(/verify/i);
		expect(deleteUrls).toHaveLength(0);

		// 2) Export #1 returns incomplete=true -> warning shown, receipt NOT stored, DELETE stays blocked
		await act(async () => {
			await latestCtrl.exportConversation("cc_sealed_p0");
		});
		expect(latestCtrl.verifiedExports["cc_sealed_p0"]).toBeUndefined();
		expect(document.querySelector("[data-cloud-export-notice]")?.getAttribute("data-cloud-export-verified")).toBe("false");
		expect(document.querySelector<HTMLButtonElement>("[data-cloud-readonly-delete]")!.disabled).toBe(true);
		await expect(latestCtrl.deleteConversation(sealedConv)).rejects.toThrow(/verify/i);
		expect(deleteUrls).toHaveLength(0);

		// 3) Export #2 fails client SHA-256 verification -> error shown, receipt NOT stored, DELETE stays blocked
		await act(async () => {
			await latestCtrl.exportConversation("cc_sealed_p0");
		});
		expect(latestCtrl.verifiedExports["cc_sealed_p0"]).toBeUndefined();
		expect(document.querySelector("[data-cloud-export-notice]")?.textContent).toMatch(/SHA-256 mismatch/i);
		expect(document.querySelector<HTMLButtonElement>("[data-cloud-readonly-delete]")!.disabled).toBe(true);
		await expect(latestCtrl.deleteConversation(sealedConv)).rejects.toThrow(/verify/i);
		expect(deleteUrls).toHaveLength(0);

		// 4) Export #3 succeeds & verifies -> receipt stored, DELETE enabled, wrong manifest still blocked, exact receipt succeeds
		await act(async () => {
			await latestCtrl.exportConversation("cc_sealed_p0");
		});
		await waitFor(() =>
			expect(latestCtrl.verifiedExports["cc_sealed_p0"]).toEqual({
				verified: true,
				sealedEntryId: 2,
				sealedSha256: validSha,
				count: 2,
			}),
		);
		expect(document.querySelector("[data-cloud-export-notice]")?.getAttribute("data-cloud-export-verified")).toBe("true");
		expect(document.querySelector<HTMLButtonElement>("[data-cloud-readonly-delete]")!.disabled).toBe(false);

		// Even with a verified receipt for (2, validSha), passing a mismatched manifest is rejected
		await expect(latestCtrl.deleteConversation({ ...sealedConv, sealedSha256: wrongSha })).rejects.toThrow(/verify/i);
		expect(deleteUrls).toHaveLength(0);

		// Deleting with matching manifest via UI ConfirmDialog enables Delete once export is verified,
		// then sends the verified receipt's exact (sealedEntryId, sealedSha256)
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-cloud-readonly-delete]")!);
		const confirmBtn = await screen.findByRole("button", { name: "Delete conversation" });
		expect((confirmBtn as HTMLButtonElement).disabled).toBe(false);
		fireEvent.click(confirmBtn);
		await waitFor(() => expect(deleteUrls).toHaveLength(1));
		expect(deleteUrls[0]).toContain("expectedSealedEntryId=2");
		expect(deleteUrls[0]).toContain(`expectedSealedSha256=${validSha}`);

		// In drain mode, deleting an unsealed conversation is also blocked until sealed + verified export
		const unsealedConv = makeConversation({ id: "cc_unsealed_drain", lifecycleState: "active" });
		await expect(latestCtrl.deleteConversation(unsealedConv)).rejects.toThrow(/seal, export, and verify/i);
		expect(deleteUrls).toHaveLength(1);
	});

	it.each([10, 20, 100, 200])(
		"P1-04: SSE reconnect missing %i entries catches up completely via multi-page hasMoreAfter loop with zero skipped entries",
		async (missedCount) => {
			const baseCount = 100;
			const totalAfterReconnect = baseCount + missedCount;
			const makeEntries = (from: number, to: number) =>
				Array.from({ length: Math.max(0, to - from + 1) }, (_, idx) => {
					const id = from + idx;
					return {
						id,
						type: "message",
						role: id % 2 === 1 ? "user" : "assistant",
						message: { role: id % 2 === 1 ? "user" : "assistant", content: `entry-${id}` },
					};
				});

			let sseCalls = 0;
			const afterEntryQueries: Array<number | null> = [];
			const sseAfterEntries: Array<string | null> = [];
			const includeLiveAppendDuringCatchUp = missedCount === 200;
			const liveAppendId = totalAfterReconnect + 1;

			const mockFetch: typeof fetch = async (input) => {
				const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				const parsed = new URL(rawUrl, "http://pika.test");

				if (parsed.pathname.endsWith("/events")) {
					sseCalls++;
					sseAfterEntries.push(parsed.searchParams.get("afterEntry"));
					if (sseCalls === 1) {
						// Initial connect at entry 100 -> goes idle/dormant, then reconnects on resync/wake
						return new Response(
							`event: snapshot\ndata: ${JSON.stringify({ entries: [], items: [], before: 1, snapshotTruncated: false })}\n\nevent: idle_close\ndata: {}\n\n`,
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}
					if (missedCount === 10) {
						// Contiguous 10-entry window fits cleanly in watch snapshot
						const delta = makeEntries(101, 110);
						return new Response(
							`event: snapshot\ndata: ${JSON.stringify({ entries: delta, items: delta, before: 100, snapshotTruncated: false })}\n\nevent: idle_close\ndata: {}\n\n`,
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}
					// >10 missed entries: server flags snapshotTruncated + gapFromEntry: 100 (even with tail entries present!)
					const tailStart = totalAfterReconnect - 9;
					const tailEntries = makeEntries(tailStart, totalAfterReconnect);
					const frames = [
						`event: snapshot\ndata: ${JSON.stringify({
							entries: tailEntries,
							items: tailEntries,
							before: tailStart,
							snapshotTruncated: true,
							gapFromEntry: baseCount,
						})}\n\n`,
					];
					if (includeLiveAppendDuringCatchUp) {
						frames.push(
							`event: entry_appended\ndata: ${JSON.stringify({
								entry: { id: liveAppendId, type: "message", role: "user", message: { role: "user", content: `entry-${liveAppendId}` } },
							})}\n\n`,
						);
					}
					frames.push("event: idle_close\ndata: {}\n\n");
					return new Response(frames.join(""), {
						status: 200,
						headers: { "Content-Type": "text/event-stream" },
					});
				}

				if (parsed.pathname.endsWith("/messages")) {
					const afterRaw = parsed.searchParams.get("afterEntry");
					const limit = Number(parsed.searchParams.get("limit") ?? "100");
					if (afterRaw === null) {
						afterEntryQueries.push(null);
						return jsonResponse(200, {
							items: makeEntries(1, baseCount),
							hasMoreBefore: false,
							hasMoreAfter: false,
						});
					}
					const after = Number(afterRaw);
					afterEntryQueries.push(after);
					const start = after + 1;
					const end = Math.min(totalAfterReconnect, after + limit);
					const items = start <= totalAfterReconnect ? makeEntries(start, end) : [];
					const hasMoreAfter = end < totalAfterReconnect;
					return jsonResponse(200, {
						items,
						nextAfterEntry: items.length > 0 ? items[items.length - 1]!.id : null,
						hasMoreAfter,
						hasMoreBefore: false,
					});
				}

				if (parsed.pathname.endsWith("/cloud/conversations/cc_gap")) {
					return jsonResponse(200, makeConversation({ id: "cc_gap", status: "running" }));
				}
				if (parsed.pathname.endsWith("/cloud/conversations")) {
					return jsonResponse(200, { items: [makeConversation({ id: "cc_gap", status: "running" })], nextCursor: null });
				}
				if (parsed.pathname.endsWith("/cloud/models")) {
					return jsonResponse(200, { providers: [] });
				}
				return jsonResponse(200, {});
			};

			// Test SSE reconnect directly via `useCloudConversations`: simulate a reconnect after initial connect
			// by using `window.dispatchEvent(new Event("focus"))` after initial dormant `idle_close`?
			// Note: `wake()` runs onResync("wake") before reconnect, so to explicitly exercise the `snapshotTruncated` + `gapFromEntry`
			// SSE reconnect path (e.g. cold reconnect without wake HTTP resync first), emit `snapshot` directly on call #1 for reconnect!
			// Let's wire sseCalls === 1 to be the reconnect snapshot right after initial HTTP load of 1..100!
			sseCalls = 1;

			const caps = new Set<CloudCapability>(["messages", "sse"]);
			let latestCtrl!: CloudConversationsController;

			function CatchUpHarness() {
				const ctrl = useCloudConversations({
					enabled: true,
					capabilities: caps,
					client: null,
					socketStatus: "open",
					routeConversationId: "cc_gap",
				});
				latestCtrl = ctrl;
				return <output data-testid="count">{ctrl.messages.length}</output>;
			}

			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(
				<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
					<QueryClientProvider client={qc}>
						<CatchUpHarness />
					</QueryClientProvider>
				</ApiContext.Provider>,
			);

			const expectedTotal = includeLiveAppendDuringCatchUp ? liveAppendId : totalAfterReconnect;
			await waitFor(() => expect(Number(screen.getByTestId("count").textContent)).toBe(expectedTotal), {
				timeout: 5_000,
			});

			// Verify strictly contiguous 1..expectedTotal with ZERO skipped entries!
			const ids = latestCtrl.messages.map((m) => m.id);
			expect(ids[0]).toBe(1);
			expect(ids[ids.length - 1]).toBe(expectedTotal);
			for (let i = 0; i < ids.length; i++) {
				expect(ids[i]).toBe(i + 1);
			}
			expect(sseAfterEntries[0]).toBe("100");
			if (missedCount === 200) {
				// Must paginate continuously: afterEntry=100 -> afterEntry=200 (never jumping to 300!)
				expect(afterEntryQueries).toContain(100);
				expect(afterEntryQueries).toContain(200);
			} else if (missedCount >= 20) {
				expect(afterEntryQueries).toContain(100);
			}
		},
	);

	it("P1-04: advances SSE afterEntry cursor ONLY after multi-page catch-up completes on resync_required", async () => {
		const makeEntries = (from: number, to: number) =>
			Array.from({ length: Math.max(0, to - from + 1) }, (_, idx) => {
				const id = from + idx;
				return {
					id,
					type: "message",
					role: "user" as const,
					message: { role: "user", content: `msg-${id}` },
				};
			});

		let sseCalls = 0;
		const sseAfterEntries: Array<string | null> = [];
		const messageAfterQueries: Array<number | null> = [];

		const mockFetch: typeof fetch = async (input) => {
			const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const parsed = new URL(rawUrl, "http://pika.test");

			if (parsed.pathname.endsWith("/events")) {
				sseCalls++;
				sseAfterEntries.push(parsed.searchParams.get("afterEntry"));
				if (sseCalls === 1) {
					return new Response('event: resync_required\ndata: {"reason":"gap"}\n\n', {
						status: 200,
						headers: { "Content-Type": "text/event-stream" },
					});
				}
				return new Response(
					'event: snapshot\ndata: {"entries":[],"items":[],"snapshotTruncated":false}\n\nevent: idle_close\ndata: {}\n\n',
					{
						status: 200,
						headers: { "Content-Type": "text/event-stream" },
					},
				);
			}

			if (parsed.pathname.endsWith("/messages")) {
				const afterRaw = parsed.searchParams.get("afterEntry");
				if (afterRaw === null) {
					messageAfterQueries.push(null);
					return jsonResponse(200, { items: makeEntries(1, 100), hasMoreBefore: false, hasMoreAfter: false });
				}
				const after = Number(afterRaw);
				messageAfterQueries.push(after);
				const end = Math.min(300, after + 100);
				const items = after < 300 ? makeEntries(after + 1, end) : [];
				return jsonResponse(200, {
					items,
					nextAfterEntry: items.length > 0 ? items[items.length - 1]!.id : null,
					hasMoreAfter: end < 300,
					hasMoreBefore: false,
				});
			}

			if (parsed.pathname.endsWith("/cloud/conversations/cc_resync")) {
				return jsonResponse(200, makeConversation({ id: "cc_resync", status: "running" }));
			}
			if (parsed.pathname.endsWith("/cloud/conversations")) {
				return jsonResponse(200, { items: [makeConversation({ id: "cc_resync", status: "running" })], nextCursor: null });
			}
			if (parsed.pathname.endsWith("/cloud/models")) {
				return jsonResponse(200, { providers: [] });
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		let latestCtrl!: CloudConversationsController;

		function ResyncHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_resync",
			});
			latestCtrl = ctrl;
			return <output data-testid="resync-count">{ctrl.messages.length}</output>;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<ResyncHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		await waitFor(() => expect(sseAfterEntries.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
		expect(Number(screen.getByTestId("resync-count").textContent)).toBe(300);
		expect(latestCtrl.messages.map((m) => m.id)).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
		// First SSE connected at 100; after resync_required ran 100->200->300, reconnect advanced to 300!
		expect(sseAfterEntries[0]).toBe("100");
		expect(sseAfterEntries[1]).toBe("300");
		expect(messageAfterQueries).toEqual([null, 100, 200]);
	});

	it("P2-02: supports server-side archived=false/true filtering and multi-page nextCursor pagination in Cloud sidebar", async () => {
		const activePage1 = Array.from({ length: 100 }, (_, i) =>
			makeConversation({
				id: `cc_act_${String(i + 1).padStart(3, "0")}`,
				name: `Active Thread ${i + 1}`,
				archived: false,
				updatedAt: 2_000_000 - i * 100,
			}),
		);
		const activePage2 = Array.from({ length: 50 }, (_, i) =>
			makeConversation({
				id: `cc_act_${String(101 + i).padStart(3, "0")}`,
				name: `Active Thread ${101 + i}`,
				archived: false,
				updatedAt: 1_900_000 - i * 100,
			}),
		);
		const archivedItems = [makeConversation({ id: "cc_arch_1", name: "Archived Postmortem", archived: true, updatedAt: 1_800_000 })];

		const listRequests: Array<{ archived: string | null; cursor: string | null; includeSealed: string | null }> = [];
		const mockFetch: typeof fetch = async (input) => {
			const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const parsed = new URL(rawUrl, "http://pika.test");
			if (parsed.pathname.endsWith("/cloud/conversations")) {
				const archived = parsed.searchParams.get("archived");
				const cursor = parsed.searchParams.get("cursor");
				const includeSealed = parsed.searchParams.get("includeSealed");
				listRequests.push({ archived, cursor, includeSealed });
				if (archived === "true") {
					return jsonResponse(200, { items: archivedItems, nextCursor: null });
				}
				if (cursor === "cursor_page_2") {
					return jsonResponse(200, { items: activePage2, nextCursor: null });
				}
				return jsonResponse(200, { items: activePage1, nextCursor: "cursor_page_2" });
			}
			if (parsed.pathname.endsWith("/cloud/models")) {
				return jsonResponse(200, { providers: [] });
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		function SidebarHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
			});
			return (
				<ConversationsSidebar
					cloudEnabled={ctrl.enabled}
					cloudDrainMode={ctrl.drainMode}
					cloudAcceptNew={ctrl.acceptNew}
					conversations={ctrl.conversations}
					showArchived={ctrl.showArchived}
					onToggleArchived={ctrl.setShowArchived}
					hasMore={ctrl.hasMoreConversations}
					loadingMore={ctrl.loadingMoreConversations}
					onLoadMore={() => void ctrl.loadMoreConversations()}
					hasVerifiedExport={ctrl.hasVerifiedExport}
					onSelect={ctrl.selectConversation}
					onNewConversation={ctrl.startNewDraft}
				/>
			);
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<SidebarHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		// Page 1: server-side archived=false + includeSealed=true, 100 active items + Load more button visible
		await waitFor(() => expect(document.querySelectorAll("[data-cloud-conversation-item]").length).toBe(100));
		expect(listRequests[0]).toEqual({ archived: "false", cursor: null, includeSealed: "true" });
		const loadMoreBtn = document.querySelector<HTMLButtonElement>("[data-cloud-load-more]");
		expect(loadMoreBtn).not.toBeNull();

		// Click Load more -> fetches cursor=cursor_page_2 and displays all 150 active conversations
		fireEvent.click(loadMoreBtn!);
		await waitFor(() => expect(document.querySelectorAll("[data-cloud-conversation-item]").length).toBe(150));
		expect(listRequests.some((r) => r.archived === "false" && r.cursor === "cursor_page_2")).toBe(true);
		expect(screen.getByText("Active Thread 150")).toBeTruthy();
		expect(document.querySelector("[data-cloud-load-more]")).toBeNull();

		// Toggle Archived -> fetches server-side archived=true and displays archived conversations
		const archivedToggle = document.querySelector<HTMLButtonElement>("[data-cloud-archived-toggle]")!;
		fireEvent.click(archivedToggle);
		await waitFor(() => expect(screen.getByText("Archived Postmortem")).toBeTruthy());
		expect(listRequests.some((r) => r.archived === "true" && r.includeSealed === "true")).toBe(true);
		expect(document.querySelectorAll("[data-cloud-conversation-item]").length).toBe(1);
	});

	it("P2-03: separates cloudMode operational state from cloudCapabilities for Seal visibility and read-only banners", async () => {
		const fullCaps = new Set<CloudCapability>(["messages", "sse", "memory", "web", "images", "drain"]);

		// Helper checks
		const enabledNormalHealth: Health = {
			ok: true,
			version: "0.4.1",
			basePath: "/",
			features: ["cloud_conversations"],
			cloudCapabilities: ["messages", "sse", "memory", "web", "images", "drain"],
			cloudMode: { enabled: true, acceptNew: true, drainMode: false, pauseExec: false },
		};
		const parsedNormal = cloudModeOf(enabledNormalHealth);
		expect(parsedNormal).toEqual({ enabled: true, acceptNew: true, drainMode: false, pauseExec: false });
		expect(isCloudDrainMode(parsedNormal, fullCaps)).toBe(false);
		expect(canSealCloudConversations(parsedNormal, fullCaps)).toBe(false);

		const enabledAndDrainingHealth: Health = {
			...enabledNormalHealth,
			cloudMode: { enabled: true, acceptNew: false, drainMode: true, pauseExec: false },
		};
		const parsedDraining = cloudModeOf(enabledAndDrainingHealth);
		expect(isCloudDrainMode(parsedDraining, fullCaps)).toBe(true);
		expect(canSealCloudConversations(parsedDraining, fullCaps)).toBe(true);

		// Legacy N-1 server without cloudMode falls back to cloudCapabilities
		expect(canSealCloudConversations(undefined, fullCaps)).toBe(true);
		expect(isCloudDrainMode(undefined, new Set<CloudCapability>(["drain"]))).toBe(true);

		const activeConv = makeConversation({ id: "cc_mode", lifecycleState: "active" });

		// 1) enabled=true, drainMode=false, acceptNew=true -> hides Seal even though cloudCapabilities has "drain"!
		const normalCtrl = makeController({
			capabilities: fullCaps,
			cloudMode: parsedNormal,
			drainMode: false,
			pauseExec: false,
			acceptNew: true,
			canSeal: false,
			activeDetail: activeConv,
		});
		const { rerender } = render(<CloudConversationCanvas ctrl={normalCtrl} />);
		expect(document.querySelector("[data-cloud-composer-input]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-drain-banner]")).toBeNull();
		fireEvent.click(document.querySelector("[data-cloud-overflow]")!);
		expect(document.querySelector("[data-cloud-menu-seal]")).toBeNull();

		// 2) enabled=true, drainMode=true, acceptNew=false -> shows drain read-only banner AND Seal action!
		const drainingCtrl = makeController({
			capabilities: fullCaps,
			cloudMode: parsedDraining,
			drainMode: true,
			pauseExec: false,
			acceptNew: false,
			canSeal: true,
			activeDetail: activeConv,
		});
		rerender(<CloudConversationCanvas ctrl={drainingCtrl} />);
		expect(document.querySelector("[data-cloud-drain-banner]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-readonly-composer]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-readonly-seal]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-composer-input]")).toBeNull();

		// 3) pauseExec=true, drainMode=false -> shows paused banner, hides Seal
		const pausedCtrl = makeController({
			capabilities: fullCaps,
			cloudMode: { enabled: true, acceptNew: false, drainMode: false, pauseExec: true },
			drainMode: false,
			pauseExec: true,
			acceptNew: false,
			canSeal: false,
			activeDetail: activeConv,
		});
		rerender(<CloudConversationCanvas ctrl={pausedCtrl} />);
		expect(document.querySelector("[data-cloud-paused-banner]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-readonly-composer]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-readonly-seal]")).toBeNull();

		// 4) acceptNew=false, drainMode=false, pauseExec=false -> shows frozen banner, hides Seal
		const frozenCtrl = makeController({
			capabilities: fullCaps,
			cloudMode: { enabled: true, acceptNew: false, drainMode: false, pauseExec: false },
			drainMode: false,
			pauseExec: false,
			acceptNew: false,
			canSeal: false,
			activeDetail: activeConv,
		});
		rerender(<CloudConversationCanvas ctrl={frozenCtrl} />);
		expect(document.querySelector("[data-cloud-frozen-banner]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-readonly-composer]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-readonly-seal]")).toBeNull();

		// 4b) Draft empty state under read-only modes does not instruct picking a model/tools below
		const frozenDraftCtrl = makeController({
			capabilities: fullCaps,
			cloudMode: { enabled: true, acceptNew: false, drainMode: false, pauseExec: false },
			drainMode: false,
			pauseExec: false,
			acceptNew: false,
			canSeal: false,
			draftMode: true,
			selectedId: undefined,
			activeDetail: undefined,
			models: { providers: [], models: [] },
		});
		rerender(<CloudConversationCanvas ctrl={frozenDraftCtrl} onOpenCloudSettings={() => {}} />);
		const frozenEmpty = document.querySelector("[data-cloud-draft-empty]");
		expect(frozenEmpty?.textContent).toContain("New cloud messages paused");
		expect(frozenEmpty?.textContent).not.toContain("Pick a model");
		expect(document.querySelector("[data-cloud-configure-magpie]")).not.toBeNull();

		const drainDraftCtrl = makeController({
			capabilities: fullCaps,
			cloudMode: { enabled: false, acceptNew: false, drainMode: true, pauseExec: false },
			drainMode: true,
			pauseExec: false,
			acceptNew: false,
			canSeal: true,
			draftMode: true,
			selectedId: undefined,
			activeDetail: undefined,
			models: { providers: [], models: [] },
		});
		rerender(<CloudConversationCanvas ctrl={drainDraftCtrl} onOpenCloudSettings={() => {}} />);
		const drainEmpty = document.querySelector("[data-cloud-draft-empty]");
		expect(drainEmpty?.textContent).toContain("Cloud Conversations are draining");
		expect(drainEmpty?.textContent).not.toContain("Pick a model");
		expect(document.querySelector("[data-cloud-configure-magpie]")).toBeNull();

		// 5) End-to-end hook derivation: useCloudConversations + CloudConversationCanvas
		cleanup();
		const hookFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/events")) {
				return new Response("event: idle_close\ndata: {}\n\n", {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			if (url.includes("/messages")) return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			if (url.includes("/cloud/conversations/cc_mode")) return jsonResponse(200, activeConv);
			if (url.includes("/cloud/conversations")) return jsonResponse(200, { items: [activeConv], nextCursor: null });
			if (url.includes("/cloud/models")) return jsonResponse(200, { providers: [] });
			return jsonResponse(200, {});
		};
		function HookModeHarness({ mode }: { mode: CloudMode }) {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: fullCaps,
				cloudMode: mode,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_mode",
			});
			return <CloudConversationCanvas ctrl={ctrl} />;
		}
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { rerender: rerenderHook } = render(
			<ApiContext.Provider value={new PikaApi("/", hookFetch)}>
				<QueryClientProvider client={qc}>
					<HookModeHarness mode={{ enabled: true, acceptNew: true, drainMode: false, pauseExec: false }} />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);
		await waitFor(() => expect(document.querySelector("[data-cloud-overflow]")).not.toBeNull());
		expect(document.querySelector("[data-cloud-drain-banner]")).toBeNull();
		fireEvent.click(document.querySelector("[data-cloud-overflow]")!);
		expect(document.querySelector("[data-cloud-menu-seal]")).toBeNull();

		rerenderHook(
			<ApiContext.Provider value={new PikaApi("/", hookFetch)}>
				<QueryClientProvider client={qc}>
					<HookModeHarness mode={{ enabled: true, acceptNew: false, drainMode: true, pauseExec: false }} />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);
		await waitFor(() => expect(document.querySelector("[data-cloud-drain-banner]")).not.toBeNull());
		expect(document.querySelector("[data-cloud-readonly-seal]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-composer-input]")).toBeNull();
	});

	it("P2-04: propagates SSE tool_execution_end isError=true vs isError=false to live tool pills", async () => {
		const sseBody = [
			'event: snapshot\ndata: {"status":"running","entries":[],"items":[],"snapshotTruncated":false}\n\n',
			'event: tool_execution_start\ndata: {"type":"tool_execution_start","toolCallId":"tc_ok","toolName":"memory_read"}\n\n',
			'event: tool_execution_end\ndata: {"type":"tool_execution_end","toolCallId":"tc_ok","toolName":"memory_read","isError":false}\n\n',
			'event: tool_execution_start\ndata: {"type":"tool_execution_start","toolCallId":"tc_fail","toolName":"cloud_mcp_call"}\n\n',
			'event: tool_execution_end\ndata: {"type":"tool_execution_end","toolCallId":"tc_fail","toolName":"cloud_mcp_call","isError":true}\n\n',
			'event: tool_execution_end\ndata: {"type":"tool_execution_end","toolCallId":"tc_unmatched","toolName":"web_search","isError":true}\n\n',
			"event: idle_close\ndata: {}\n\n",
		].join("");

		const mockFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/events")) {
				return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
			}
			if (url.includes("/messages")) {
				return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			}
			if (url.includes("/cloud/conversations/cc_tools")) {
				return jsonResponse(200, makeConversation({ id: "cc_tools", status: "running" }));
			}
			if (url.includes("/cloud/conversations")) {
				return jsonResponse(200, { items: [makeConversation({ id: "cc_tools", status: "running" })], nextCursor: null });
			}
			if (url.includes("/cloud/models")) {
				return jsonResponse(200, { providers: [] });
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		function ToolStatusHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_tools",
			});
			return <CloudConversationCanvas ctrl={ctrl} />;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<ToolStatusHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		const okPill = await waitFor(() => {
			const el = document.querySelector("[data-cloud-active-tool='tc_ok']");
			if (!el) throw new Error("missing tc_ok");
			return el;
		});
		const failPill = await waitFor(() => {
			const el = document.querySelector("[data-cloud-active-tool='tc_fail']");
			if (!el) throw new Error("missing tc_fail");
			return el;
		});

		expect(okPill.getAttribute("data-cloud-tool-status")).toBe("done");
		expect(okPill.textContent).not.toMatch(/failed/i);

		expect(failPill.getAttribute("data-cloud-tool-status")).toBe("error");
		expect(failPill.textContent).toMatch(/cloud_mcp_call/);
		expect(failPill.textContent).toMatch(/failed/i);

		const unmatchedPill = document.querySelector("[data-cloud-active-tool='tc_unmatched']")!;
		expect(unmatchedPill).not.toBeNull();
		expect(unmatchedPill.getAttribute("data-cloud-tool-status")).toBe("error");
		expect(unmatchedPill.textContent).toMatch(/web_search/);
	});

	it("P2-01: hides Service Tier picker for non-OpenAI direct providers (anthropic-messages, google-generative-ai) and keeps it visible for OpenAI-family / default Magpie", async () => {
		// Pure helper checks
		expect(cloudApiSupportsServiceTier(undefined)).toBe(true);
		expect(cloudApiSupportsServiceTier(null)).toBe(true);
		expect(cloudApiSupportsServiceTier("openai-completions")).toBe(true);
		expect(cloudApiSupportsServiceTier("openai-responses")).toBe(true);
		expect(cloudApiSupportsServiceTier("openai-codex-responses")).toBe(true);
		expect(cloudApiSupportsServiceTier("azure-openai-responses")).toBe(true);
		expect(cloudApiSupportsServiceTier("anthropic-messages")).toBe(false);
		expect(cloudApiSupportsServiceTier("google-generative-ai")).toBe(false);

		// Verify CloudApiClient.listModels propagates provider-level `api` to both models and providerApis
		const modelsClient = new CloudApiClient(
			new PikaApi("/", async () =>
				jsonResponse(200, {
					providers: [
						{
							id: "magpie",
							providerId: "magpie",
							name: "Cloud Magpie",
							configured: true,
							models: [{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra" }],
						},
						{
							id: "openai-direct",
							providerId: "openai-direct",
							name: "OpenAI Direct",
							api: "openai-responses",
							configured: true,
							models: [{ id: "gpt-5", name: "GPT-5" }],
						},
						{
							id: "anthropic-direct",
							providerId: "anthropic-direct",
							name: "Anthropic Direct",
							api: "anthropic-messages",
							configured: true,
							models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
						},
						{
							id: "google-direct",
							providerId: "google-direct",
							name: "Google Direct",
							api: "google-generative-ai",
							configured: true,
							models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
						},
					],
				}),
			),
		);
		const normalizedModels = await modelsClient.listModels();
		expect(normalizedModels.providerApis).toEqual({
			"openai-direct": "openai-responses",
			"anthropic-direct": "anthropic-messages",
			"google-direct": "google-generative-ai",
		});
		expect(normalizedModels.models.find((m) => m.id === "claude-sonnet-4-5")?.api).toBe("anthropic-messages");
		expect(normalizedModels.models.find((m) => m.id === "gemini-2.5-pro")?.api).toBe("google-generative-ai");

		// 1) Default Magpie (no `api` field) -> Service Tier picker visible
		const { rerender } = render(
			<CloudConversationCanvas
				ctrl={makeController({
					models: normalizedModels,
					activeDetail: makeConversation({ provider: "magpie", model: "gpt-6.2-astra" }),
				})}
			/>,
		);
		expect(document.querySelector("[data-cloud-service-tier]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-service-tier]")?.getAttribute("data-tier-value")).toBe("standard");
		expect(document.querySelector("[data-cloud-service-tier]")?.textContent).toContain("Standard");

		// 2) OpenAI direct (`openai-responses`) -> Service Tier picker visible
		rerender(
			<CloudConversationCanvas
				ctrl={makeController({
					models: normalizedModels,
					activeDetail: makeConversation({ provider: "openai-direct", model: "gpt-5" }),
				})}
			/>,
		);
		expect(document.querySelector("[data-cloud-service-tier]")).not.toBeNull();

		// 3) OpenAI completions (`openai-completions`) -> Service Tier picker visible
		rerender(
			<CloudConversationCanvas
				ctrl={makeController({
					models: {
						...normalizedModels,
						models: [...normalizedModels.models, { id: "gpt-4o", name: "GPT-4o", provider: "openrouter", api: "openai-completions" }],
					},
					activeDetail: makeConversation({ provider: "openrouter", model: "gpt-4o" }),
				})}
			/>,
		);
		expect(document.querySelector("[data-cloud-service-tier]")).not.toBeNull();

		// 4) Anthropic direct (`anthropic-messages`) -> Service Tier picker hidden
		rerender(
			<CloudConversationCanvas
				ctrl={makeController({
					models: normalizedModels,
					activeDetail: makeConversation({ provider: "anthropic-direct", model: "claude-sonnet-4-5" }),
				})}
			/>,
		);
		expect(document.querySelector("[data-cloud-service-tier]")).toBeNull();

		// 5) Google direct (`google-generative-ai`) -> Service Tier picker hidden
		rerender(
			<CloudConversationCanvas
				ctrl={makeController({
					models: normalizedModels,
					activeDetail: makeConversation({ provider: "google-direct", model: "gemini-2.5-pro" }),
				})}
			/>,
		);
		expect(document.querySelector("[data-cloud-service-tier]")).toBeNull();
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 9. RFC-010 R2 dual-review regressions (Opus P1-2/P1-3/P2-3/P2-4/P2-5/P2-10 & Astra P1-07/P1-08/P1-10/P2-01/P2-05)

describe("RFC-010 R2 dual-review regressions", () => {
	it("Opus P1-2: sidebar Delete row menu opens ConfirmDialog and NEVER deletes on 1 click", async () => {
		const onDeleteCloud = vi.fn();
		const activeConv = makeConversation({ id: "cc_side_del", name: "Important Architecture Thread" });
		render(
			<ConversationsSidebar
				cloudEnabled
				conversations={[activeConv]}
				selectedId={activeConv.id}
				onSelect={vi.fn()}
				onNewConversation={vi.fn()}
				onDelete={onDeleteCloud}
			/>,
		);

		// Open row menu and click Delete…
		fireEvent.click(document.querySelector("[data-cloud-row-menu='cc_side_del']")!);
		const deleteItem = await waitFor(() => {
			const el = document.querySelector("[data-cloud-row-delete='cc_side_del']");
			if (!el) throw new Error("missing sidebar delete item");
			return el;
		});
		fireEvent.click(deleteItem);

		// Single click MUST NOT delete; ConfirmDialog MUST open.
		expect(onDeleteCloud).not.toHaveBeenCalled();
		const confirmBtn = await screen.findByRole("button", { name: "Delete conversation" });
		expect(confirmBtn).toBeTruthy();
		expect(screen.getByText("Delete “Important Architecture Thread”?")).toBeTruthy();

		// Clicking Cancel closes dialog without deleting.
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(onDeleteCloud).not.toHaveBeenCalled();
		await waitFor(() => expect(screen.queryByRole("button", { name: "Delete conversation" })).toBeNull());

		// Re-open and confirm -> calls onDeleteCloud once with target conversation.
		fireEvent.click(document.querySelector("[data-cloud-row-menu='cc_side_del']")!);
		const deleteItem2 = await waitFor(() => {
			const el = document.querySelector("[data-cloud-row-delete='cc_side_del']");
			if (!el) throw new Error("missing sidebar delete item 2");
			return el;
		});
		fireEvent.click(deleteItem2);
		fireEvent.click(await screen.findByRole("button", { name: "Delete conversation" }));
		expect(onDeleteCloud).toHaveBeenCalledTimes(1);
		expect(onDeleteCloud.mock.calls[0]?.[0]).toMatchObject({ id: "cc_side_del" });
	});

	it("Opus P1-3 + Astra P1-10: validates Cloud draft model against live /api/v1/cloud/models and ignores unroutable Node preferences", async () => {
		const cloudModels = {
			providers: [
				{
					providerId: "magpie",
					name: "Cloud Magpie",
					configured: true,
					models: [{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 200_000 }],
				},
				{
					providerId: "openai-direct",
					name: "OpenAI Direct",
					configured: true,
					models: [{ id: "gpt-5", name: "GPT-5", reasoning: true, contextWindow: 128_000 }],
				},
			],
			models: [
				{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "magpie", reasoning: true, contextWindow: 200_000 },
				{ id: "gpt-5", name: "GPT-5", provider: "openai-direct", reasoning: true, contextWindow: 128_000 },
			],
		};

		// Pure resolver checks
		expect(resolveCloudDraftModel(cloudModels.providers, { provider: "anthropic", modelId: "claude-opus-4" })).toEqual({
			provider: "magpie",
			modelId: "gpt-6.2-astra",
		});
		expect(resolveCloudDraftModel(cloudModels.providers, { provider: "magpie", modelId: "nonexistent-model" })).toEqual({
			provider: "magpie",
			modelId: "gpt-6.2-astra",
		});
		expect(resolveCloudDraftModel(cloudModels.providers, { provider: "openai-direct", modelId: "gpt-5" })).toEqual({
			provider: "openai-direct",
			modelId: "gpt-5",
		});
		expect(resolveCloudDraftModel([], { provider: "anthropic", modelId: "claude-opus-4" })).toEqual({});

		// Persist an unroutable Node preference (`anthropic/claude-opus-4`) in localStorage.
		saveLastSelection({ provider: "anthropic", modelId: "claude-opus-4" });

		// 1) Even while `/api/v1/cloud/models` is still loading, NEVER expose `anthropic` on the draft;
		//    once Cloud models arrive, fall back cleanly to first available Cloud model (`magpie/gpt-6.2-astra`).
		const createAndSend = vi.fn(async () => makeConversation({ provider: "magpie", model: "gpt-6.2-astra" }));
		const loadingDraftCtrl = makeController({
			draftMode: true,
			selectedId: undefined,
			activeDetail: undefined,
			activeSummary: undefined,
			models: undefined,
			loadingModels: true,
			createAndSend,
		});
		const { rerender } = render(<CloudConversationCanvas ctrl={loadingDraftCtrl} />);
		expect(document.querySelector("[data-cloud-model-trigger]")?.textContent).not.toMatch(/claude-opus-4/i);

		rerender(
			<CloudConversationCanvas
				ctrl={makeController({
					draftMode: true,
					selectedId: undefined,
					activeDetail: undefined,
					activeSummary: undefined,
					models: cloudModels,
					loadingModels: false,
					createAndSend,
				})}
			/>,
		);
		await waitFor(() => expect(document.querySelector("[data-cloud-model-trigger]")?.textContent).toMatch(/GPT-6\.2 Astra/i));

		fireEvent.change(document.querySelector("[data-cloud-composer-input]")!, { target: { value: "Hello cloud" } });
		fireEvent.click(document.querySelector("[data-cloud-send]")!);
		await waitFor(() => expect(createAndSend).toHaveBeenCalledTimes(1));
		expect(createAndSend).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: "magpie",
				model: "gpt-6.2-astra",
				message: "Hello cloud",
			}),
		);

		// 2) When stored preference matches a live Cloud provider+model (`openai-direct/gpt-5`), reuse it!
		cleanup();
		saveLastSelection({ provider: "openai-direct", modelId: "gpt-5" });
		const createWithValidPref = vi.fn(async () => makeConversation({ provider: "openai-direct", model: "gpt-5" }));
		render(
			<CloudConversationCanvas
				ctrl={makeController({
					draftMode: true,
					selectedId: undefined,
					activeDetail: undefined,
					activeSummary: undefined,
					models: cloudModels,
					loadingModels: false,
					createAndSend: createWithValidPref,
				})}
			/>,
		);
		expect(document.querySelector("[data-cloud-model-trigger]")?.textContent).toMatch(/GPT-5/i);
		fireEvent.change(document.querySelector("[data-cloud-composer-input]")!, { target: { value: "Use direct OpenAI" } });
		fireEvent.click(document.querySelector("[data-cloud-send]")!);
		await waitFor(() => expect(createWithValidPref).toHaveBeenCalledTimes(1));
		expect(createWithValidPref).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: "openai-direct",
				model: "gpt-5",
			}),
		);
	});

	it("Astra P1-07 + Opus P2-3: shows Continue when status is queued with no active run and does NOT spin Thinking indefinitely", async () => {
		expect(isActiveCloudStatus("running")).toBe(true);
		expect(isActiveCloudStatus("queued")).toBe(false);
		expect(canContinueCloudStatus("paused")).toBe(true);
		expect(canContinueCloudStatus("interrupted")).toBe(true);
		expect(canContinueCloudStatus("error")).toBe(true);
		expect(canContinueCloudStatus("queued")).toBe(true);
		expect(canContinueCloudStatus("running")).toBe(false);
		expect(canContinueCloudStatus("idle")).toBe(false);

		const commandsSent: Array<{ id: string; body: unknown }> = [];
		const sseBody = [
			'event: snapshot\ndata: {"status":"running","entries":[],"items":[],"snapshotTruncated":false}\n\n',
			'event: message_update\ndata: {"type":"message_update","kind":"text_delta","delta":"Partial answer..."}\n\n',
			'event: status\ndata: {"status":"queued"}\n\n',
			"event: idle_close\ndata: {}\n\n",
		].join("");

		let detailStatus: CloudConversationDetail["status"] = "running";
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (init?.method === "POST" && url.includes("/commands")) {
				const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
				commandsSent.push({ id: "cc_queued", body });
				detailStatus = "running";
				return jsonResponse(202, { ok: true, command: "continue", submissionId: "101" });
			}
			if (url.includes("/events")) {
				return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
			}
			if (url.includes("/messages")) {
				return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			}
			if (url.includes("/cloud/conversations/cc_queued")) {
				return jsonResponse(200, makeConversation({ id: "cc_queued", status: detailStatus, pendingInboxCount: 1 }));
			}
			if (url.includes("/cloud/conversations")) {
				return jsonResponse(200, {
					items: [makeConversation({ id: "cc_queued", status: detailStatus, pendingInboxCount: 1 })],
					nextCursor: null,
				});
			}
			if (url.includes("/cloud/models")) {
				return jsonResponse(200, { providers: [] });
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		function QueuedHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_queued",
			});
			return <CloudConversationCanvas ctrl={ctrl} />;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<QueuedHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		// After SSE transitions running -> queued (no active generation), Thinking… spinner MUST NOT render,
		// queued notice renders, and Continue button is available.
		const continueBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-cloud-continue]");
			if (!btn) throw new Error("missing Continue button for queued status");
			return btn;
		});
		expect(screen.queryByText("Thinking…")).toBeNull();
		expect(document.querySelector("[data-cloud-queued-notice]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-abort]")).toBeNull();

		// Clicking Continue sends POST /commands { type: "continue" }
		fireEvent.click(continueBtn);
		await waitFor(() => expect(commandsSent).toHaveLength(1));
		expect(commandsSent[0]?.body).toEqual({ type: "continue" });
	});

	it("Astra P1-08 + Opus P2-4: reuses identical Idempotency-Key, requestId, and createdConversationId across uncertain retries, and mints fresh IDs on change or after settled results", async () => {
		const createCalls: Array<{ idempotencyKey: string | null; body: unknown }> = [];
		const messageCalls: Array<{ conversationId: string; requestId: string; message: string; delivery?: string }> = [];
		let createAttempt = 0;
		let messageAttempt = 0;

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const headers = new Headers(init?.headers);
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

			if (method === "POST" && url.endsWith("/cloud/conversations")) {
				createAttempt++;
				createCalls.push({ idempotencyKey: headers.get("Idempotency-Key"), body });
				if (createAttempt === 1) {
					// Attempt 1: network drop before response arrives (uncertain error)
					throw new TypeError("Failed to fetch");
				}
				return jsonResponse(201, makeConversation({ id: "cc_idem_1", status: "idle" }));
			}

			if (method === "POST" && url.includes("/messages")) {
				messageAttempt++;
				const match = /\/cloud\/conversations\/([^/]+)\/messages/.exec(url);
				messageCalls.push({
					conversationId: match?.[1] ?? "",
					requestId: String(body?.requestId ?? ""),
					message: String(body?.message ?? ""),
					...(typeof body?.delivery === "string" ? { delivery: body.delivery } : {}),
				});
				if (messageAttempt === 1) {
					// First message after create succeeded fails with uncertain 503
					return jsonResponse(503, { error: "upstream_unavailable", message: "Transient 503" });
				}
				if (messageAttempt === 3) {
					// Active conversation message fails with network drop (uncertain)
					throw new TypeError("Network connection lost");
				}
				if (messageAttempt === 5) {
					// Active conversation message fails with definitive 400 rejection
					return jsonResponse(400, { error: "bad_request", message: "Definitive 400" });
				}
				return jsonResponse(202, {
					ok: true,
					accepted: true,
					submissionId: String(100 + messageAttempt),
					requestId: String(body?.requestId ?? ""),
					deduplicated: false,
					queued: false,
					status: "running",
				});
			}

			if (url.includes("/events")) {
				return new Response("event: idle_close\ndata: {}\n\n", {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			if (url.includes("/messages")) {
				return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			}
			if (url.includes("/cloud/conversations/cc_idem_1")) {
				return jsonResponse(200, makeConversation({ id: "cc_idem_1", status: "running" }));
			}
			if (url.includes("/cloud/conversations")) {
				return jsonResponse(200, { items: [], nextCursor: null });
			}
			if (url.includes("/cloud/models")) {
				return jsonResponse(200, { providers: [] });
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		let latestCtrl!: CloudConversationsController;
		function IdemHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
			});
			latestCtrl = ctrl;
			return <output data-testid="selected">{ctrl.selectedId ?? "draft"}</output>;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<IdemHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		const draftInput = { message: "Initial prompt", provider: "magpie", model: "claude-sonnet-5-5" };

		// 1) Draft create attempt #1 drops on network -> uncertain error
		await act(async () => {
			await expect(latestCtrl.createAndSend(draftInput)).rejects.toThrow(/Failed to fetch/i);
		});
		expect(createCalls).toHaveLength(1);
		const firstIdemKey = createCalls[0]!.idempotencyKey;
		expect(firstIdemKey).toBeTruthy();

		// 2) Draft retry #2 with identical content -> REUSES exact Idempotency-Key!
		//    Create succeeds (`cc_idem_1`), then first message returns uncertain 503.
		await act(async () => {
			await expect(latestCtrl.createAndSend(draftInput)).rejects.toThrow();
		});
		expect(createCalls).toHaveLength(2);
		expect(createCalls[1]!.idempotencyKey).toBe(firstIdemKey);
		expect(messageCalls).toHaveLength(1);
		expect(messageCalls[0]!.conversationId).toBe("cc_idem_1");
		const firstMsgReqId = messageCalls[0]!.requestId;
		expect(firstMsgReqId).toBeTruthy();

		// 3) Draft retry #3 with identical content -> SKIPS POST /conversations (reuses createdConversationId `cc_idem_1`)
		//    and REUSES exact same `requestId` on POST /messages!
		await act(async () => {
			await latestCtrl.createAndSend(draftInput);
		});
		expect(createCalls).toHaveLength(2);
		expect(messageCalls).toHaveLength(2);
		expect(messageCalls[1]!.conversationId).toBe("cc_idem_1");
		expect(messageCalls[1]!.requestId).toBe(firstMsgReqId);
		await waitFor(() => expect(latestCtrl.activeDetail?.id).toBe("cc_idem_1"));

		// 4) Existing conversation sendMessage fails on network drop (attempt #3) -> retry reuses exact `requestId`!
		await act(async () => {
			await expect(latestCtrl.sendMessage({ message: "Follow up", delivery: "steer" })).rejects.toThrow(/Network/i);
		});
		expect(messageCalls).toHaveLength(3);
		const followUpReqId = messageCalls[2]!.requestId;
		expect(followUpReqId).not.toBe(firstMsgReqId);

		await act(async () => {
			await latestCtrl.sendMessage({ message: "Follow up", delivery: "steer" });
		});
		expect(messageCalls).toHaveLength(4);
		expect(messageCalls[3]!.requestId).toBe(followUpReqId);

		// 5) After settled 202 success, sending identical text again mints a FRESH `requestId`!
		//    And when that attempt fails with definitive 400 (attempt #5), retrying mints ANOTHER fresh `requestId`!
		await act(async () => {
			await expect(latestCtrl.sendMessage({ message: "Follow up", delivery: "steer" })).rejects.toThrow();
		});
		expect(messageCalls).toHaveLength(5);
		const reqId5 = messageCalls[4]!.requestId;
		expect(reqId5).not.toBe(followUpReqId);

		await act(async () => {
			await latestCtrl.sendMessage({ message: "Follow up", delivery: "steer" });
		});
		expect(messageCalls).toHaveLength(6);
		expect(messageCalls[5]!.requestId).not.toBe(reqId5);

		// 6) Modifying delivery or message content after an uncertain failure mints a fresh `requestId`!
		messageAttempt = 2; // next call (3) will throw uncertain network error
		await act(async () => {
			await expect(latestCtrl.sendMessage({ message: "Check logs", delivery: "steer" })).rejects.toThrow(/Network/i);
		});
		const steerReqId = messageCalls[6]!.requestId;
		await act(async () => {
			await latestCtrl.sendMessage({ message: "Check logs", delivery: "follow_up" });
		});
		expect(messageCalls[7]!.requestId).not.toBe(steerReqId);
	});

	it("Opus P2-5: clears stale activeDetail/messages/streaming immediately on conversation switch and blocks stale-ID actions while loading", async () => {
		const conv1 = makeConversation({ id: "cc_one", name: "Conversation One", status: "running" });
		const conv2 = makeConversation({ id: "cc_two", name: "Conversation Two", status: "idle" });

		let resolveConv2!: (resp: Response) => void;
		const conv2Gate = new Promise<Response>((resolve) => {
			resolveConv2 = resolve;
		});
		const mutatedRequests: Array<{ method: string; url: string }> = [];

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			if (method !== "GET" || url.includes("/export")) {
				mutatedRequests.push({ method, url });
				return jsonResponse(200, { ok: true });
			}
			if (url.includes("/events")) {
				return new Response(
					'event: snapshot\ndata: {"status":"running","streamingText":"Live from One","entries":[],"items":[]}\n\nevent: idle_close\ndata: {}\n\n',
					{ status: 200, headers: { "Content-Type": "text/event-stream" } },
				);
			}
			if (url.includes("/cloud/conversations/cc_one/messages")) {
				return jsonResponse(200, {
					items: [{ id: 1, type: "message", role: "user", message: { role: "user", content: "Msg in One" } }],
					hasMoreBefore: false,
					hasMoreAfter: false,
				});
			}
			if (url.includes("/cloud/conversations/cc_two/messages")) {
				return conv2Gate.then(() =>
					jsonResponse(200, {
						items: [{ id: 10, type: "message", role: "user", message: { role: "user", content: "Msg in Two" } }],
						hasMoreBefore: false,
						hasMoreAfter: false,
					}),
				);
			}
			if (url.includes("/cloud/conversations/cc_one")) {
				return jsonResponse(200, conv1);
			}
			if (url.includes("/cloud/conversations/cc_two")) {
				return conv2Gate;
			}
			if (url.includes("/cloud/conversations")) {
				return jsonResponse(200, { items: [conv1, conv2], nextCursor: null });
			}
			if (url.includes("/cloud/models")) {
				return jsonResponse(200, { providers: [] });
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		let latestCtrl!: CloudConversationsController;
		function SwitchHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_one",
			});
			latestCtrl = ctrl;
			return <CloudConversationCanvas ctrl={ctrl} />;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<SwitchHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		// Wait for cc_one to fully hydrate with messages and streaming text.
		await waitFor(() => expect(latestCtrl.activeDetail?.id).toBe("cc_one"));
		await waitFor(() => expect(latestCtrl.messages).toHaveLength(1));
		await waitFor(() => expect(latestCtrl.streaming.text).toBe("Live from One"));

		// Switch to cc_two while cc_two's fetch is still pending!
		act(() => {
			latestCtrl.selectConversation("cc_two");
		});

		// Stale detail, messages, and streaming MUST be cleared IMMEDIATELY; canvas renders loading (never cc_one or draft hero).
		expect(latestCtrl.selectedId).toBe("cc_two");
		expect(latestCtrl.activeDetail).toBeUndefined();
		expect(latestCtrl.messages).toEqual([]);
		expect(latestCtrl.streaming).toEqual({ text: "", thinking: "", activeTools: [] });
		expect(document.querySelector("[data-cloud-loading-detail]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-draft-empty]")).toBeNull();
		expect(document.querySelector("[data-cloud-overflow]")).toBeNull();

		// ALL active action handlers targeting stale cc_one (or still-loading cc_two) MUST reject without sending ANY HTTP request!
		await expect(latestCtrl.patchConversation("cc_one", { tools: { memory: false } })).rejects.toThrow(/changed/i);
		await expect(latestCtrl.sendCommand("cc_one", { type: "abort" })).rejects.toThrow(/changed/i);
		await expect(latestCtrl.exportConversation("cc_one")).rejects.toThrow(/changed/i);
		await expect(latestCtrl.sealConversation("cc_one")).rejects.toThrow(/changed/i);
		await expect(latestCtrl.repairArchive("cc_one")).rejects.toThrow(/changed/i);
		await expect(latestCtrl.deleteConversation(conv1)).rejects.toThrow(/changed/i);
		await expect(latestCtrl.sendMessage({ message: "Too early" })).rejects.toThrow(/changed/i);
		expect(mutatedRequests).toHaveLength(0);

		// Now resolve cc_two -> hydrates cleanly and displays Conversation Two.
		resolveConv2(jsonResponse(200, conv2));
		await waitFor(() => expect(latestCtrl.activeDetail?.id).toBe("cc_two"));
		await waitFor(() => expect(latestCtrl.messages[0]?.id).toBe(10));
		expect(document.querySelector("[data-cloud-conversation-title]")?.textContent).toBe("Conversation Two");
	});

	it("Opus P2-10 + Astra P2-05: uses availableInputContextWindow(contextWindow, maxTokens) to warn accurately before sending", () => {
		// Exact unified formula: Math.max(0, contextWindow - maxTokens - 4096)
		expect(availableInputContextWindow(200_000, 50_000)).toBe(145_904);
		expect(availableInputContextWindow(32_000, 8_000)).toBe(19_904);
		expect(availableInputContextWindow(4_000, 2_000)).toBe(0);

		// 1) Opus P1-2: Image token estimation uses fixed 1,600 tokens/image (NOT base64Bytes/3!).
		//    A 480 KiB (or 512 KiB) image on a 200K/50K model MUST NOT trigger context-window overflow warning,
		//    and two 512 KiB images also fit well within 145,904 available input tokens while wire caps stay separate.
		expect(CLOUD_IMAGE_TOKEN_COST_ESTIMATE).toBe(1_600);
		expect(estimateCloudPromptTokens(19, 1)).toBe(Math.ceil(19 / 3) + 1_600);
		const img480KiB = {
			type: "image" as const,
			mimeType: "image/jpeg" as const,
			data: "A".repeat(480 * 1024),
		};
		const img480Budget = estimateCloudSendBudget({
			message: "Describe this image",
			images: [img480KiB],
			queued: false,
			contextWindow: 200_000,
			maxTokens: 50_000,
		});
		expect(img480Budget.wireLimitExceeded).toBe(false);
		expect(img480Budget.availableInputTokens).toBe(145_904);
		expect(img480Budget.estimatedPromptTokens).toBe(Math.ceil(19 / 3) + 1_600);
		expect(img480Budget.contextWindowExceeded).toBe(false);
		expect(img480Budget.severity).toBe("none");
		expect(img480Budget.warning).toBeNull();

		const maxBase64Img = {
			type: "image" as const,
			mimeType: "image/png" as const,
			data: "A".repeat(CLOUD_MAX_IMAGE_BASE64_BYTES),
		};
		const twoImgsBudget = estimateCloudSendBudget({
			message: "Compare these two images",
			images: [maxBase64Img, maxBase64Img],
			queued: false,
			contextWindow: 200_000,
			maxTokens: 50_000,
		});
		expect(twoImgsBudget.wireLimitExceeded).toBe(false);
		expect(twoImgsBudget.estimatedPromptTokens).toBe(Math.ceil(24 / 3) + 2 * 1_600);
		expect(twoImgsBudget.contextWindowExceeded).toBe(false);

		// Queued wire cap (512 KiB) remains strictly enforced by bytes independently of token count!
		const queuedLargeImgBudget = estimateCloudSendBudget({
			message: "Queued image",
			images: [maxBase64Img],
			queued: true,
			contextWindow: 200_000,
			maxTokens: 50_000,
		});
		expect(queuedLargeImgBudget.wireLimitExceeded).toBe(true);
		expect(queuedLargeImgBudget.exceeds).toBe(true);
		expect(queuedLargeImgBudget.contextWindowExceeded).toBe(false);

		// Existing context tokens + 1 image (1,600 tokens) exceeding small model window DOES warn!
		const smallImgOverflow = estimateCloudSendBudget({
			message: "Check",
			images: [img480KiB],
			queued: false,
			contextWindow: 32_000,
			maxTokens: 8_000,
			existingContextTokens: 18_500,
		});
		expect(smallImgOverflow.contextWindowExceeded).toBe(true);
		expect(smallImgOverflow.severity).toBe("warning");
		expect(smallImgOverflow.warning).toMatch(/20k available input window/i);

		// 2) Approaching queued inbox item limit (8/8 items) blocks & warns accurately before sending.
		const fullInboxBudget = estimateCloudSendBudget({
			message: "One more follow-up",
			images: [],
			queued: true,
			pendingInboxCount: 8,
			pendingInboxBytes: 12_000,
		});
		expect(fullInboxBudget.inboxItemLimitExceeded).toBe(true);
		expect(fullInboxBudget.exceeds).toBe(true);
		expect(fullInboxBudget.severity).toBe("error");
		expect(fullInboxBudget.warning).toMatch(/8\/8 items/i);

		// 3) UI renders pre-send warning in CloudConversationCanvas when approaching target model's available input window!
		const smallModelCtrl = makeController({
			models: {
				providers: [
					{
						providerId: "magpie",
						name: "Cloud Magpie",
						configured: true,
						models: [{ id: "small-32k", name: "Small 32K", contextWindow: 32_000, maxTokens: 8_000 }],
					},
				],
				models: [{ id: "small-32k", name: "Small 32K", provider: "magpie", contextWindow: 32_000, maxTokens: 8_000 }],
			},
			activeDetail: makeConversation({
				provider: "magpie",
				model: "small-32k",
				contextUsage: { tokens: 16_500, contextWindow: 32_000, percent: 52 },
			}),
		});
		render(<CloudConversationCanvas ctrl={smallModelCtrl} />);
		// Typing ~4,000 tokens (12,000 bytes) + 16,500 existing tokens > 19,904 available input window
		fireEvent.change(document.querySelector("[data-cloud-composer-input]")!, {
			target: { value: "x".repeat(12_000) },
		});
		const banner = document.querySelector("[data-cloud-budget-warning]");
		expect(banner).not.toBeNull();
		expect(banner?.getAttribute("data-cloud-budget-severity")).toBe("warning");
		expect(banner?.textContent).toMatch(/20k available input window/i);
	});

	it("R3 P1 #2: aligns deriveCloudMaxTokens with Rust, forwards discovered contextWindow/maxTokens/api on create & PATCH, and saves optional provider limits", async () => {
		// 1) Exact Rust parity for deriveCloudMaxTokens(cw) across small, medium, and large windows
		expect(deriveCloudMaxTokens(4_096)).toBe(256);
		expect(deriveCloudMaxTokens(4_500)).toBe(404);
		expect(deriveCloudMaxTokens(8_192)).toBe(2_048);
		expect(deriveCloudMaxTokens(12_000)).toBe(3_000);
		expect(deriveCloudMaxTokens(32_000)).toBe(8_000);
		expect(deriveCloudMaxTokens(200_000)).toBe(50_000);
		expect(deriveCloudMaxTokens(1_000_000)).toBe(64_000);

		expect(sanitizeCloudModelMetaHints({ contextWindow: 32_768, maxTokens: 4_096, api: "anthropic-messages" })).toEqual({
			contextWindow: 32_768,
			maxTokens: 4_096,
			api: "anthropic-messages",
		});
		expect(sanitizeCloudModelMetaHints({ contextWindow: 1_000, maxTokens: 4_096, api: "unknown-api" })).toEqual({
			maxTokens: 4_096,
		});
		expect(validateCloudProviderModelLimits(32_768, 4_096)).toBeNull();
		expect(validateCloudProviderModelLimits(4_096, 4_096)).toMatch(/smaller than context window/i);
		expect(validateCloudProviderModelLimits(1_024, undefined)).toMatch(/between 4,096/i);

		// 2) Wire forwarding on createConversation + patchConversation via useCloudConversations & CloudConversationCanvas
		const wireBodies: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
		const discoveredModels = {
			providers: [
				{
					id: "direct-32k",
					providerId: "direct-32k",
					name: "Direct 32K",
					api: "anthropic-messages",
					configured: true,
					contextWindow: 32_768,
					maxTokens: 4_096,
					models: [
						{ id: "mini-32k", name: "Mini 32K", contextWindow: 32_768, maxTokens: 4_096 },
						{ id: "tiny-8k", name: "Tiny 8K", contextWindow: 8_192, maxTokens: 2_048 },
					],
				},
			],
		};

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			if ((method === "POST" || method === "PATCH") && body && !url.includes("/messages")) {
				wireBodies.push({ method, url, body });
			}
			if (method === "POST" && url.endsWith("/cloud/conversations")) {
				return jsonResponse(201, makeConversation({ id: "cc_hints", provider: "direct-32k", model: "mini-32k" }));
			}
			if (method === "PATCH" && url.includes("/cloud/conversations/cc_hints")) {
				return jsonResponse(
					200,
					makeConversation({
						id: "cc_hints",
						provider: String(body?.provider ?? "direct-32k"),
						model: String(body?.model ?? "tiny-8k"),
					}),
				);
			}
			if (method === "POST" && url.includes("/messages")) {
				return jsonResponse(202, {
					ok: true,
					accepted: true,
					submissionId: "77",
					requestId: String(body?.requestId ?? ""),
					deduplicated: false,
					queued: false,
					status: "running",
				});
			}
			if (url.includes("/events")) {
				return new Response("event: idle_close\ndata: {}\n\n", {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			if (url.includes("/messages")) {
				return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			}
			if (url.includes("/cloud/conversations/cc_hints")) {
				return jsonResponse(200, makeConversation({ id: "cc_hints", provider: "direct-32k", model: "mini-32k" }));
			}
			if (url.includes("/cloud/conversations")) {
				return jsonResponse(200, { items: [], nextCursor: null });
			}
			if (url.includes("/cloud/models")) {
				return jsonResponse(200, discoveredModels);
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		let latestCtrl!: CloudConversationsController;
		function HintsHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
			});
			latestCtrl = ctrl;
			return <CloudConversationCanvas ctrl={ctrl} />;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<HintsHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		await waitFor(() => expect(document.querySelector("[data-cloud-model-trigger]")?.textContent).toMatch(/Mini 32K/i));

		// Draft create sends discovered contextWindow, maxTokens, and api on POST /cloud/conversations
		fireEvent.change(document.querySelector("[data-cloud-composer-input]")!, { target: { value: "Hello 32k" } });
		fireEvent.click(document.querySelector("[data-cloud-send]")!);
		await waitFor(() => expect(wireBodies.some((w) => w.method === "POST")).toBe(true));
		const createReq = wireBodies.find((w) => w.method === "POST")!;
		expect(createReq.body).toMatchObject({
			provider: "direct-32k",
			model: "mini-32k",
			contextWindow: 32_768,
			maxTokens: 4_096,
			api: "anthropic-messages",
		});

		// Switching model in CloudConversationCanvas forwards discovered hints on PATCH /cloud/conversations/:id
		await waitFor(() => expect(latestCtrl.activeDetail?.id).toBe("cc_hints"));
		fireEvent.click(document.querySelector("[data-cloud-model-trigger]")!);
		const tinyOption = await screen.findByText(/Tiny 8K/i);
		fireEvent.click(tinyOption);
		await waitFor(() => expect(wireBodies.some((w) => w.method === "PATCH")).toBe(true));
		const patchReq = wireBodies.find((w) => w.method === "PATCH")!;
		expect(patchReq.body).toMatchObject({
			provider: "direct-32k",
			model: "tiny-8k",
			contextWindow: 8_192,
			maxTokens: 2_048,
			api: "anthropic-messages",
		});

		// 3) Unified Providers settings form validates and persists optional contextWindow & maxTokens
		cleanup();
		const providerPuts: Array<Record<string, unknown>> = [];
		const settingsFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			if (url.includes("/settings/providers") && method === "PUT" && body) {
				providerPuts.push(body);
				return jsonResponse(200, {
					vaultConfigured: true,
					revision: 1,
					snapshotRev: 1,
					updatedAt: 1_798_000_000_000,
					providers: (body.providers as Array<Record<string, unknown>>).map((p) => ({
						...p,
						hasApiKey: true,
						keyHint: "…1234",
						cloudReady: true,
						cloudIssue: null,
						headers: p.headers ?? {},
						models: p.models ?? [],
						updatedAt: 1_798_000_000_000,
					})),
					nodes: [],
				});
			}
			return jsonResponse(200, { vaultConfigured: true, revision: 0, snapshotRev: 0, updatedAt: null, providers: [], nodes: [] });
		};

		const settingsQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", settingsFetch)}>
				<QueryClientProvider client={settingsQc}>
					<UnifiedProvidersSection />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);
		const addBtn = await waitFor(() => {
			const el = document.querySelector("[data-provider-add-direct]");
			if (!el) throw new Error("missing add direct provider button");
			return el;
		});
		fireEvent.click(addBtn);
		fireEvent.change(document.querySelector("[data-provider-id='0']")!, { target: { value: "local-vllm" } });
		fireEvent.change(document.querySelector("[data-provider-url='0']")!, {
			target: { value: "https://llm.example.com/v1" },
		});
		fireEvent.change(document.querySelector("[data-provider-key='0']")!, { target: { value: "sk-vllm-1" } });

		// Invalid maxTokens >= contextWindow is rejected inline before PUT (limits live in a collapsed disclosure)
		fireEvent.click(document.querySelector("[data-provider-limits-toggle='0']")!);
		fireEvent.change(document.querySelector("[data-provider-context-window='0']")!, { target: { value: "8192" } });
		fireEvent.change(document.querySelector("[data-provider-max-tokens='0']")!, { target: { value: "8192" } });
		fireEvent.click(document.querySelector("[data-providers-save-bar][data-providers-save] button[type='submit']")!);
		expect(await screen.findByText(/smaller than context window/i)).toBeTruthy();
		expect(providerPuts).toHaveLength(0);

		// Valid optional contextWindow & maxTokens are saved in PUT /settings/providers
		fireEvent.change(document.querySelector("[data-provider-context-window='0']")!, {
			target: { value: "32768" },
		});
		fireEvent.change(document.querySelector("[data-provider-max-tokens='0']")!, { target: { value: "4096" } });
		fireEvent.click(document.querySelector("[data-providers-save-bar][data-providers-save] button[type='submit']")!);
		await waitFor(() => expect(providerPuts).toHaveLength(1));
		expect((providerPuts[0]?.providers as Array<Record<string, unknown>>)?.[0]).toMatchObject({
			id: "local-vllm",
			contextWindow: 32_768,
			maxTokens: 4_096,
		});
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 10. RFC-010 R3 dual-review Web regressions (Astra P1-04/P1-10/P2-01/P2-02/P2-03 + Opus Web P1-1..P2-11)

describe("RFC-010 R3 dual-review Web regressions", () => {
	it("Astra P1-04 + P2-02: preserves MCP allowedTools tri-state (undefined, [], ['a,b']), Provider openai-responses, and custom headers on same vs changed origin", async () => {
		// 1) Pure serializer round-trip checks
		expect(normalizeProviderApi("openai-responses")).toBe("openai-responses");
		expect(normalizeProviderApi("openai-codex-responses")).toBe("openai-codex-responses");
		expect(normalizeProviderApi(undefined)).toBe("openai-completions");

		const mcpRows = [
			mapCloudMcpServerToEditable({
				id: "all-tools",
				name: "All Tools",
				url: "https://mcp-a.example.com/v1",
				hasAuthToken: false,
				tokenHint: null,
				enabled: true,
				allowedTools: null,
				headers: { "X-Tenant": "acme" },
			}),
			mapCloudMcpServerToEditable({
				id: "deny-all",
				name: "Deny All",
				url: "https://mcp-b.example.com/v1",
				hasAuthToken: false,
				tokenHint: null,
				enabled: true,
				allowedTools: [],
			}),
			mapCloudMcpServerToEditable({
				id: "comma-tool",
				name: "Comma Tool",
				url: "https://mcp-c.example.com/v1",
				hasAuthToken: false,
				tokenHint: null,
				enabled: true,
				allowedTools: ["a,b", "read_issue"],
			}),
		];
		const mcpRes = serializeCloudMcpServersForSave(mcpRows);
		expect(mcpRes.ok).toBe(true);
		if (mcpRes.ok) {
			expect("allowedTools" in mcpRes.payload[0]!).toBe(false);
			expect(mcpRes.payload[0]!.headers).toEqual({ "X-Tenant": "acme" });
			// Empty allowlist MUST remain `[]` (deny ALL tools), never dropped to `undefined`!
			expect(mcpRes.payload[1]!.allowedTools).toEqual([]);
			// Tool name containing comma MUST NOT be split!
			expect(mcpRes.payload[2]!.allowedTools).toEqual(["a,b", "read_issue"]);
		}

		// Provider openai-responses + custom headers same origin vs changed origin
		const provRow = mapProviderEntryToEditable({
			id: "oai-resp",
			name: "OpenAI Responses",
			kind: "direct",
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
			hasApiKey: true,
			keyHint: "…9999",
			enabled: true,
			cloudReady: true,
			cloudIssue: null,
			headers: { "OpenAI-Organization": "org-123", "X-Custom": "val" },
			models: [],
			updatedAt: 1_798_000_000_000,
		});
		const sameOriginSave = serializeProvidersForSave([{ ...provRow, baseUrl: "https://api.openai.com/v2" }]);
		expect(sameOriginSave.ok).toBe(true);
		if (sameOriginSave.ok) {
			expect(sameOriginSave.payload[0]!.api).toBe("openai-responses");
			expect(sameOriginSave.payload[0]!.headers).toEqual({
				"OpenAI-Organization": "org-123",
				"X-Custom": "val",
			});
		}

		// Changed origin WITHOUT clearing or confirming headers MUST be blocked!
		const changedOriginBlocked = serializeProvidersForSave([
			{ ...provRow, baseUrl: "https://proxy.other.example.com/v1", apiKey: "sk-new-origin" },
		]);
		expect(changedOriginBlocked.ok).toBe(false);
		if (!changedOriginBlocked.ok) {
			expect(changedOriginBlocked.error).toMatch(/origin changed.*custom headers/i);
		}

		// Changed origin WITH headers cleared omits headers!
		const changedOriginCleared = serializeProvidersForSave([
			{ ...provRow, baseUrl: "https://proxy.other.example.com/v1", apiKey: "sk-new-origin", headersCleared: true },
		]);
		expect(changedOriginCleared.ok).toBe(true);
		if (changedOriginCleared.ok) {
			expect(changedOriginCleared.payload[0]!.headers).toBeUndefined();
		}

		// Changed origin WITH explicit re-confirmation forwards headers intentionally!
		const changedOriginConfirmed = serializeProvidersForSave([
			{
				...provRow,
				baseUrl: "https://proxy.other.example.com/v1",
				apiKey: "sk-new-origin",
				confirmHeadersForNewOrigin: true,
			},
		]);
		expect(changedOriginConfirmed.ok).toBe(true);
		if (changedOriginConfirmed.ok) {
			expect(changedOriginConfirmed.payload[0]!.headers).toEqual({
				"OpenAI-Organization": "org-123",
				"X-Custom": "val",
			});
		}

		// 2) Full rendered UI round-trip for UnifiedProvidersSection + CloudMcpSettingsSection
		const putPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			if (method === "PUT" && body) {
				putPayloads.push({ url, body });
				if (url.includes("settings/providers")) {
					return jsonResponse(200, {
						vaultConfigured: true,
						revision: 2,
						snapshotRev: 2,
						updatedAt: 1_798_000_000_000,
						providers: (body.providers as Array<Record<string, unknown>>).map((p) => ({
							...p,
							hasApiKey: true,
							keyHint: "…9999",
							cloudReady: true,
							cloudIssue: null,
							headers: p.headers ?? {},
							models: p.models ?? [],
							updatedAt: 1_798_000_000_000,
						})),
						nodes: [],
					});
				}
				return jsonResponse(200, {
					vaultConfigured: true,
					revision: 2,
					updatedAt: 1_798_000_000_000,
					servers: (body.servers as Array<Record<string, unknown>>).map((s) => ({
						...s,
						hasAuthToken: false,
						tokenHint: null,
					})),
				});
			}
			if (url.includes("settings/providers")) {
				return jsonResponse(200, {
					vaultConfigured: true,
					revision: 1,
					snapshotRev: 1,
					updatedAt: 1_798_000_000_000,
					providers: [
						{
							id: "oai-resp",
							name: "OpenAI Responses",
							kind: "direct",
							api: "openai-responses",
							baseUrl: "https://api.openai.com/v1",
							hasApiKey: true,
							keyHint: "…9999",
							enabled: true,
							cloudReady: true,
							cloudIssue: null,
							headers: { "X-Org": "pika" },
							models: [],
							updatedAt: 1_798_000_000_000,
						},
					],
					nodes: [],
				});
			}
			if (url.includes("cloud-mcp")) {
				return jsonResponse(200, {
					vaultConfigured: true,
					revision: 1,
					updatedAt: 1_798_000_000_000,
					servers: [
						{
							id: "locked-mcp",
							name: "Locked MCP",
							url: "https://mcp.example.com/v1",
							hasAuthToken: false,
							tokenHint: null,
							enabled: true,
							allowedTools: [],
							headers: { "X-Mcp-Scope": "readonly" },
						},
					],
				});
			}
			return jsonResponse(200, {});
		};

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<UnifiedProvidersSection />
					<CloudMcpSettingsSection />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		// Provider loads with "OpenAI Responses" and preserved headers bar on same origin
		await waitFor(() => expect(document.querySelector("[data-provider-api='0']")?.textContent).toContain("OpenAI Responses"));
		expect(document.querySelector("[data-provider-headers-preserved='0']")).not.toBeNull();
		fireEvent.click(document.querySelector("[data-providers-save]")!);
		await waitFor(() => expect(putPayloads.some((p) => p.url.includes("settings/providers"))).toBe(true));
		const savedProvider = (
			putPayloads.find((p) => p.url.includes("settings/providers"))!.body.providers as Array<Record<string, unknown>>
		)[0]!;
		expect(savedProvider.api).toBe("openai-responses");
		expect(savedProvider.headers).toEqual({ "X-Org": "pika" });

		// MCP loads with empty allowlist warning ("denies all tools") and preserves `[]` + headers on save
		await waitFor(() => expect(document.querySelector("[data-cloud-mcp-tools-deny-all='0']")).not.toBeNull());
		fireEvent.click(document.querySelector("[data-cloud-mcp-save]")!);
		await waitFor(() => expect(putPayloads.some((p) => p.url.includes("cloud-mcp"))).toBe(true));
		const savedMcp1 = (putPayloads.find((p) => p.url.includes("cloud-mcp"))!.body.servers as Array<Record<string, unknown>>)[0]!;
		expect(savedMcp1.allowedTools).toEqual([]);
		expect(savedMcp1.headers).toEqual({ "X-Mcp-Scope": "readonly" });

		// Add literal tool name containing a comma ("a,b") via UI input -> saved verbatim as ["a,b"]
		fireEvent.change(document.querySelector("[data-cloud-mcp-tool-input='0']")!, { target: { value: "a,b" } });
		fireEvent.click(document.querySelector("[data-cloud-mcp-tool-add='0']")!);
		expect(document.querySelector("[data-cloud-mcp-tool-chip='a,b']")).not.toBeNull();
		fireEvent.click(document.querySelector("[data-cloud-mcp-save]")!);
		await waitFor(() => expect(putPayloads.filter((p) => p.url.includes("cloud-mcp"))).toHaveLength(2));
		const savedMcp2 = (putPayloads.filter((p) => p.url.includes("cloud-mcp"))[1]!.body.servers as Array<Record<string, unknown>>)[0]!;
		expect(savedMcp2.allowedTools).toEqual(["a,b"]);

		// Switch MCP URL to a new origin -> blocked until custom headers cleared or confirmed!
		fireEvent.change(document.querySelector("[data-cloud-mcp-url='0']")!, {
			target: { value: "https://mcp-new.other.example.com/v1" },
		});
		fireEvent.click(document.querySelector("[data-cloud-mcp-save]")!);
		await waitFor(() => expect(document.querySelector("[data-cloud-mcp-error]")?.textContent).toMatch(/origin changed.*custom headers/i));
		expect(putPayloads.filter((p) => p.url.includes("cloud-mcp"))).toHaveLength(2);

		// Clearing headers allows saving to the new origin without forwarding old headers
		fireEvent.click(document.querySelector("[data-cloud-mcp-clear-headers='0']")!);
		fireEvent.click(document.querySelector("[data-cloud-mcp-save]")!);
		await waitFor(() => expect(putPayloads.filter((p) => p.url.includes("cloud-mcp"))).toHaveLength(3));
		const savedMcp3 = (putPayloads.filter((p) => p.url.includes("cloud-mcp"))[2]!.body.servers as Array<Record<string, unknown>>)[0]!;
		expect(savedMcp3.headers).toBeUndefined();
	});

	it("Astra P1-10 + Opus P2-3: isolates composer drafts, async image downscaling, and failed-send recovery per conversation while preserving draft->conv transition", async () => {
		const convA = makeConversation({ id: "cc_a", name: "Conversation A" });
		const convB = makeConversation({ id: "cc_b", name: "Conversation B" });

		// 1) Draft text isolation on A -> B switch (and A's draft preserved when returning to A)
		const ctrlA = makeController({ selectedId: "cc_a", activeDetail: convA, activeSummary: convA });
		const ctrlB = makeController({ selectedId: "cc_b", activeDetail: convB, activeSummary: convB });
		let resolveDownscale!: (img: {
			type: "image";
			name: string;
			data: string;
			mimeType: "image/png";
			originalBytes: number;
			encodedBase64Bytes: number;
			downscaled: boolean;
		}) => void;
		const deferredDownscale = vi.fn(
			() =>
				new Promise<{
					type: "image";
					name: string;
					data: string;
					mimeType: "image/png";
					originalBytes: number;
					encodedBase64Bytes: number;
					downscaled: boolean;
				}>((resolve) => {
					resolveDownscale = resolve;
				}),
		);

		const { rerender } = render(<CloudConversationCanvas ctrl={ctrlA} downscaleImage={deferredDownscale} />);
		const inputA = document.querySelector<HTMLTextAreaElement>("[data-cloud-composer-input]")!;
		fireEvent.change(inputA, { target: { value: "Draft meant only for A" } });
		expect(inputA.value).toBe("Draft meant only for A");

		// Start async image downscaling in A
		const fileInput = document.querySelector<HTMLInputElement>("[data-cloud-image-input]")!;
		const fakePng = new File([new Uint8Array([1, 2, 3])], "secret-a.png", { type: "image/png" });
		fireEvent.change(fileInput, { target: { files: [fakePng] } });
		expect(deferredDownscale).toHaveBeenCalledTimes(1);

		// Switch A -> B BEFORE async image downscaling completes!
		rerender(<CloudConversationCanvas ctrl={ctrlB} downscaleImage={deferredDownscale} />);
		const inputB = document.querySelector<HTMLTextAreaElement>("[data-cloud-composer-input]")!;
		expect(inputB.value).toBe("");
		expect(document.querySelector("[data-cloud-image-chip]")).toBeNull();

		// Now resolve A's in-flight image downscale -> MUST NOT land in B!
		await act(async () => {
			resolveDownscale({
				type: "image",
				name: "secret-a.png",
				data: "AAAA",
				mimeType: "image/png",
				originalBytes: 128,
				encodedBase64Bytes: 4,
				downscaled: false,
			});
			await Promise.resolve();
		});
		expect(document.querySelector("[data-cloud-image-chip]")).toBeNull();
		expect(inputB.value).toBe("");

		// Switching back to A preserves A's unsent text, and the cancelled downscale did NOT pop in unexpectedly
		rerender(<CloudConversationCanvas ctrl={ctrlA} downscaleImage={deferredDownscale} />);
		expect(document.querySelector<HTMLTextAreaElement>("[data-cloud-composer-input]")!.value).toBe("Draft meant only for A");
		expect(document.querySelector("[data-cloud-image-chip]")).toBeNull();

		// 2) Send failure in A after switching to B MUST NOT restore A's text/images into B!
		let rejectSendA!: (err: Error) => void;
		const sendMessageA = vi.fn(
			() =>
				new Promise<void>((_resolve, reject) => {
					rejectSendA = reject;
				}),
		);
		const ctrlASend = makeController({
			selectedId: "cc_a",
			activeDetail: convA,
			activeSummary: convA,
			sendMessage: sendMessageA,
		});
		const immediateDownscale = vi.fn(async (file: File) => ({
			type: "image" as const,
			name: file.name,
			data: "BBBB",
			mimeType: "image/png" as const,
			originalBytes: 64,
			encodedBase64Bytes: 4,
			downscaled: false,
		}));
		rerender(<CloudConversationCanvas ctrl={ctrlASend} downscaleImage={immediateDownscale} />);
		fireEvent.change(document.querySelector<HTMLInputElement>("[data-cloud-image-input]")!, {
			target: { files: [new File([new Uint8Array([9])], "attach-a.png", { type: "image/png" })] },
		});
		await waitFor(() => expect(document.querySelector("[data-cloud-image-chip='0']")).not.toBeNull());
		fireEvent.click(document.querySelector("[data-cloud-send]")!);
		expect(sendMessageA).toHaveBeenCalledTimes(1);

		// Immediately switch to B before A's send fails
		rerender(<CloudConversationCanvas ctrl={ctrlB} downscaleImage={immediateDownscale} />);
		expect(document.querySelector<HTMLTextAreaElement>("[data-cloud-composer-input]")!.value).toBe("");

		// Reject A's in-flight send -> B's composer MUST remain completely empty!
		await act(async () => {
			rejectSendA(new Error("network drop"));
			await Promise.resolve();
		});
		expect(document.querySelector<HTMLTextAreaElement>("[data-cloud-composer-input]")!.value).toBe("");
		expect(document.querySelector("[data-cloud-image-chip]")).toBeNull();

		// Switching back to A shows A's recovered text and attachment intact in A's own bucket!
		rerender(<CloudConversationCanvas ctrl={ctrlASend} downscaleImage={immediateDownscale} />);
		expect(document.querySelector<HTMLTextAreaElement>("[data-cloud-composer-input]")!.value).toBe("Draft meant only for A");
		expect(document.querySelector("[data-cloud-image-chip='0']")).not.toBeNull();

		// 3) Normal `"__draft__"` -> newly created `convId` creation flow clears draft cleanly
		cleanup();
		const createdConv = makeConversation({ id: "cc_created", name: "Fresh Cloud Thread" });
		const createAndSend = vi.fn(async () => createdConv);
		const draftCtrl = makeController({
			draftMode: true,
			selectedId: undefined,
			activeDetail: undefined,
			activeSummary: undefined,
			createAndSend,
		});
		const { rerender: rerenderDraft } = render(<CloudConversationCanvas ctrl={draftCtrl} />);
		fireEvent.change(document.querySelector("[data-cloud-composer-input]")!, { target: { value: "Hello new thread" } });
		fireEvent.click(document.querySelector("[data-cloud-send]")!);
		await waitFor(() => expect(createAndSend).toHaveBeenCalledTimes(1));
		rerenderDraft(
			<CloudConversationCanvas
				ctrl={makeController({
					draftMode: false,
					selectedId: "cc_created",
					activeDetail: createdConv,
					activeSummary: createdConv,
				})}
			/>,
		);
		expect(document.querySelector<HTMLTextAreaElement>("[data-cloud-composer-input]")!.value).toBe("");
	});

	it("Opus Web P1-1 / P2-1: SSE reconnect replaces streaming state cleanly (clears on non-running, replaces on running, retains ONLY on running+snapshotTruncated)", async () => {
		let sseCall = 0;
		const sseResponses = [
			// Connection #1: streaming partial text + thinking + active tool, then drops (EOF -> reconnects)
			[
				'event: snapshot\ndata: {"status":"running","streamingText":"Old partial","streamingThinking":"Old thought","live":{"tools":[{"callId":"t1","name":"web_search","status":"running"}]},"entries":[],"items":[],"snapshotTruncated":false}\n\n',
				"event: idle_close\ndata: {}\n\n",
			].join(""),
			// Connection #2 (after wake): running with snapshotTruncated=true and NO streamingText -> retains previous partial while catch-up runs!
			['event: snapshot\ndata: {"status":"running","snapshotTruncated":true}\n\n', "event: idle_close\ndata: {}\n\n"].join(""),
			// Connection #3 (after wake): running next step with snapshotTruncated=false -> REPLACES prior partial cleanly!
			[
				'event: snapshot\ndata: {"status":"running","streamingText":"Step 2 ","streamingThinking":"","live":{"tools":[]},"entries":[],"items":[],"snapshotTruncated":false}\n\n',
				'event: message_update\ndata: {"type":"message_update","kind":"text_delta","delta":"ready"}\n\n',
				"event: idle_close\ndata: {}\n\n",
			].join(""),
			// Connection #4 (after wake): answer finished during disconnect -> status="idle" -> clears streaming state IMMEDIATELY!
			[
				'event: snapshot\ndata: {"status":"idle","streamingText":"","streamingThinking":"","entries":[{"id":2,"type":"message","role":"assistant","message":{"role":"assistant","content":"Final complete answer"}}],"items":[{"id":2,"type":"message","role":"assistant","message":{"role":"assistant","content":"Final complete answer"}}],"snapshotTruncated":false}\n\n',
				"event: idle_close\ndata: {}\n\n",
			].join(""),
		];

		let currentStatus: CloudConversationDetail["status"] = "running";
		const mockFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/events")) {
				const body = sseResponses[Math.min(sseCall++, sseResponses.length - 1)]!;
				return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
			}
			if (url.includes("/messages")) {
				return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			}
			if (url.includes("/cloud/conversations/cc_stream")) {
				return jsonResponse(200, makeConversation({ id: "cc_stream", status: currentStatus }));
			}
			if (url.includes("/cloud/conversations")) {
				return jsonResponse(200, { items: [makeConversation({ id: "cc_stream", status: currentStatus })], nextCursor: null });
			}
			if (url.includes("/cloud/models")) return jsonResponse(200, { providers: [] });
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		let latestCtrl!: CloudConversationsController;
		function StreamReconnectHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_stream",
			});
			latestCtrl = ctrl;
			return (
				<div>
					<output data-testid="st-text">{ctrl.streaming.text}</output>
					<output data-testid="st-think">{ctrl.streaming.thinking}</output>
					<output data-testid="st-tools">{ctrl.streaming.activeTools.length}</output>
					<output data-testid="st-mode">{ctrl.transportMode}</output>
				</div>
			);
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<StreamReconnectHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		// 1) Initial snapshot populates streaming state and goes dormant
		await waitFor(() => expect(screen.getByTestId("st-text").textContent).toBe("Old partial"));
		expect(screen.getByTestId("st-think").textContent).toBe("Old thought");
		expect(screen.getByTestId("st-tools").textContent).toBe("1");
		await waitFor(() => expect(screen.getByTestId("st-mode").textContent).toBe("dormant"));

		// 2) Wake -> snapshotTruncated=true while running retains prior partial text/thinking/tools
		act(() => {
			window.dispatchEvent(new Event("focus"));
		});
		await waitFor(() => expect(sseCall).toBe(2));
		await waitFor(() => expect(screen.getByTestId("st-mode").textContent).toBe("dormant"));
		expect(screen.getByTestId("st-text").textContent).toBe("Old partial");
		expect(screen.getByTestId("st-think").textContent).toBe("Old thought");
		expect(screen.getByTestId("st-tools").textContent).toBe("1");

		// 3) Wake -> non-truncated running snapshot replaces prior text/thinking/tools cleanly (zero stale concat!)
		act(() => {
			window.dispatchEvent(new Event("focus"));
		});
		await waitFor(() => expect(sseCall).toBe(3));
		await waitFor(() => expect(screen.getByTestId("st-text").textContent).toBe("Step 2 ready"));
		expect(screen.getByTestId("st-think").textContent).toBe("");
		expect(screen.getByTestId("st-tools").textContent).toBe("0");
		await waitFor(() => expect(screen.getByTestId("st-mode").textContent).toBe("dormant"));

		// 4) Wake -> snapshot with status="idle" clears streaming IMMEDIATELY (zero stale partial below final answer!)
		currentStatus = "idle";
		act(() => {
			window.dispatchEvent(new Event("focus"));
		});
		await waitFor(() => expect(sseCall).toBe(4));
		await waitFor(() => expect(screen.getByTestId("st-text").textContent).toBe(""));
		expect(latestCtrl.streaming).toEqual({ text: "", thinking: "", activeTools: [] });
		expect(latestCtrl.messages.some((m) => m.id === 2)).toBe(true);
	});

	it("Opus Web P1-3 / P2-2: uses honest immediate-lock copy, auto-disables Memory in draft when Web/MCP toggled on, and confirms before locking existing unlocked conversation", async () => {
		// 1) Draft mode: turning Web ON automatically disables Memory and shows immediate-lock notice
		const createAndSend = vi.fn(async () => makeConversation({ dataAccessMode: "external_tools" }));
		const draftCtrl = makeController({
			draftMode: true,
			selectedId: undefined,
			activeDetail: undefined,
			activeSummary: undefined,
			createAndSend,
		});
		const { rerender } = render(<CloudConversationCanvas ctrl={draftCtrl} />);
		expect(document.querySelector("[data-cloud-access-lock]")).toBeNull();

		fireEvent.click(document.querySelector("[data-cloud-tools-trigger]")!);
		const memBtn = document.querySelector<HTMLButtonElement>("[data-cloud-tool='memory']")!;
		const webBtn = document.querySelector<HTMLButtonElement>("[data-cloud-tool='web']")!;
		expect(memBtn.getAttribute("data-checked") !== null || memBtn.getAttribute("data-state") === "checked").toBe(true);
		expect(webBtn.getAttribute("data-checked")).toBeNull();

		fireEvent.click(webBtn);
		expect(webBtn.getAttribute("data-checked") !== null).toBe(true);
		expect(memBtn.getAttribute("data-checked")).toBeNull();
		expect(document.querySelector("[data-cloud-access-lock]")).toBeNull();

		// Turning Memory back ON in draft clears Web/MCP
		fireEvent.click(memBtn);
		expect(memBtn.getAttribute("data-checked") !== null).toBe(true);
		expect(webBtn.getAttribute("data-checked")).toBeNull();

		// 2) Existing unlocked conversation: clicking Web opens confirmation dialog before PATCHing!
		const patchConversation = vi.fn(async () =>
			makeConversation({ dataAccessMode: "external_tools", tools: { memory: false, web: true, mcp: false } }),
		);
		const unlockedCtrl = makeController({
			activeDetail: makeConversation({
				id: "cc_unlock",
				dataAccessMode: "unrestricted",
				tools: { memory: true, web: false, mcp: false },
			}),
			selectedId: "cc_unlock",
			patchConversation,
		});
		rerender(<CloudConversationCanvas ctrl={unlockedCtrl} />);
		if (!document.querySelector("[data-cloud-tool='web']")) fireEvent.click(document.querySelector("[data-cloud-tools-trigger]")!);
		fireEvent.click(await waitFor(() => document.querySelector("[data-cloud-tool='web']")!));
		expect(patchConversation).not.toHaveBeenCalled();
		expect(document.querySelector("[data-cloud-confirm-external-tools]")).not.toBeNull();

		// Cancel does NOT patch
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(patchConversation).not.toHaveBeenCalled();

		// Re-click Web and confirm -> patches `{ web: true, memory: false }`
		if (!document.querySelector("[data-cloud-tool='web']")) fireEvent.click(document.querySelector("[data-cloud-tools-trigger]")!);
		fireEvent.click(document.querySelector("[data-cloud-tool='web']")!);
		fireEvent.click(await screen.findByRole("button", { name: "Enable Web" }));
		expect(patchConversation).toHaveBeenCalledTimes(1);
		expect(patchConversation).toHaveBeenCalledWith("cc_unlock", {
			tools: { memory: false, web: true, mcp: false },
		});
	});

	it("Astra P2-01 + Opus P2-4: retries failed initial GET (503 isolate_busy honoring Retry-After) before subscribing SSE, and preserves gap cursor on mid-catchup failure and page cap", async () => {
		// Part A: Initial GET 503 isolate_busy with Retry-After -> retries BEFORE subscribing to SSE!
		let initialDetailCalls = 0;
		let sseConnectCalls = 0;
		const sseAfterParams: Array<string | null> = [];
		const makeEntry = (id: number) => ({
			id,
			type: "message",
			role: "user" as const,
			message: { role: "user", content: `entry-${id}` },
		});

		let failPage2Once = true;
		let sseRound = 0;
		const afterQueries: Array<number | null> = [];

		const mockFetch: typeof fetch = async (input) => {
			const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const parsed = new URL(rawUrl, "http://pika.test");

			if (parsed.pathname.endsWith("/cloud/conversations/cc_retry_gap")) {
				initialDetailCalls++;
				if (initialDetailCalls === 1) {
					return jsonResponse(503, { error: "isolate_busy", message: "Conversation busy, retry shortly" }, { "Retry-After": "0" });
				}
				return jsonResponse(200, makeConversation({ id: "cc_retry_gap", status: "running" }));
			}
			if (parsed.pathname.endsWith("/events")) {
				sseConnectCalls++;
				sseAfterParams.push(parsed.searchParams.get("afterEntry"));
				sseRound++;
				if (sseRound === 1) {
					// Gap at 100 while server already has up to 150, PLUS live entry 151 arrives!
					return new Response(
						[
							`event: snapshot\ndata: ${JSON.stringify({ status: "running", snapshotTruncated: true, gapFromEntry: 100, lastEntryId: 150 })}\n\n`,
							`event: entry_appended\ndata: ${JSON.stringify({ entry: makeEntry(151) })}\n\n`,
							"event: idle_close\ndata: {}\n\n",
						].join(""),
						{ status: 200, headers: { "Content-Type": "text/event-stream" } },
					);
				}
				return new Response(
					'event: snapshot\ndata: {"status":"idle","entries":[],"items":[],"snapshotTruncated":false}\n\nevent: idle_close\ndata: {}\n\n',
					{ status: 200, headers: { "Content-Type": "text/event-stream" } },
				);
			}
			if (parsed.pathname.endsWith("/messages")) {
				const afterRaw = parsed.searchParams.get("afterEntry");
				if (afterRaw === null) {
					afterQueries.push(null);
					return jsonResponse(200, {
						items: Array.from({ length: 100 }, (_, i) => makeEntry(i + 1)),
						hasMoreBefore: true,
						hasMoreAfter: false,
					});
				}
				const after = Number(afterRaw);
				afterQueries.push(after);
				if (after === 100) {
					return jsonResponse(200, {
						items: Array.from({ length: 20 }, (_, i) => makeEntry(101 + i)),
						nextAfterEntry: 120,
						hasMoreAfter: true,
						hasMoreBefore: false,
					});
				}
				if (after === 120 && failPage2Once) {
					failPage2Once = false;
					return jsonResponse(503, { error: "isolate_busy", message: "Busy on page 2" });
				}
				if (after === 120) {
					return jsonResponse(200, {
						items: Array.from({ length: 30 }, (_, i) => makeEntry(121 + i)),
						nextAfterEntry: 150,
						hasMoreAfter: false,
						hasMoreBefore: false,
					});
				}
				return jsonResponse(200, { items: [], hasMoreAfter: false, hasMoreBefore: false });
			}
			if (parsed.pathname.endsWith("/cloud/conversations")) {
				return jsonResponse(200, { items: [makeConversation({ id: "cc_retry_gap", status: "running" })], nextCursor: null });
			}
			if (parsed.pathname.endsWith("/cloud/models")) return jsonResponse(200, { providers: [] });
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		let latestCtrl!: CloudConversationsController;
		function RetryGapHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_retry_gap",
			});
			latestCtrl = ctrl;
			return <output data-testid="rg-count">{ctrl.messages.length}</output>;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<RetryGapHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		// Wait for initial retry to succeed, SSE #1 to connect at afterEntry=100, page 1 (101..120) to merge, and page 2 to fail!
		await waitFor(() => expect(Number(screen.getByTestId("rg-count").textContent)).toBe(120), { timeout: 5_000 });
		expect(initialDetailCalls).toBeGreaterThanOrEqual(2);
		expect(sseConnectCalls).toBe(1);
		expect(sseAfterParams[0]).toBe("100");
		expect(latestCtrl.hasMoreBefore).toBe(true);
		// Live entry 151 MUST NOT have advanced confirmed cursor past 120!
		await waitFor(() => expect(latestCtrl.transportMode).toBe("dormant"));

		// Wake triggers incremental catch-up starting at 120 (NOT 151!), fetching 121..150 and draining buffered 151!
		act(() => {
			window.dispatchEvent(new Event("focus"));
		});
		await waitFor(() => expect(Number(screen.getByTestId("rg-count").textContent)).toBe(151), { timeout: 5_000 });
		expect(latestCtrl.messages.map((m) => m.id)).toEqual(Array.from({ length: 151 }, (_, i) => i + 1));
		// SSE reconnect #2 only advances to 151 AFTER the full gap 121..150 was filled!
		await waitFor(() => expect(sseAfterParams.length).toBeGreaterThanOrEqual(2));
		expect(sseAfterParams[1]).toBe("151");
		// Initial load ran twice (attempt 0 got 503 on detail while messages ran, attempt 1 succeeded),
		// then catch-up fetched afterEntry=100, failed on afterEntry=120, and resumed strictly at afterEntry=120!
		expect(afterQueries).toEqual([null, null, 100, 120, 120]);

		// Part B: MAX_CLOUD_CATCHUP_PAGES (50 pages) cap holds confirmed cursor and buffers live entries!
		cleanup();
		const capAfterQueries: Array<number | null> = [];
		const capSseAfter: Array<string | null> = [];
		let capSseRound = 0;
		const capFetch: typeof fetch = async (input) => {
			const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const parsed = new URL(rawUrl, "http://pika.test");
			if (parsed.pathname.endsWith("/events")) {
				capSseAfter.push(parsed.searchParams.get("afterEntry"));
				capSseRound++;
				if (capSseRound === 1) {
					return new Response(
						[
							`event: snapshot\ndata: ${JSON.stringify({ status: "running", snapshotTruncated: true, gapFromEntry: 10, lastEntryId: 65 })}\n\n`,
							`event: entry_appended\ndata: ${JSON.stringify({ entry: makeEntry(66) })}\n\n`,
							"event: idle_close\ndata: {}\n\n",
						].join(""),
						{ status: 200, headers: { "Content-Type": "text/event-stream" } },
					);
				}
				return new Response('event: snapshot\ndata: {"status":"idle","entries":[],"items":[]}\n\nevent: idle_close\ndata: {}\n\n', {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			if (parsed.pathname.endsWith("/messages")) {
				const afterRaw = parsed.searchParams.get("afterEntry");
				if (afterRaw === null) {
					capAfterQueries.push(null);
					return jsonResponse(200, {
						items: Array.from({ length: 10 }, (_, i) => makeEntry(i + 1)),
						hasMoreBefore: false,
						hasMoreAfter: false,
					});
				}
				const after = Number(afterRaw);
				capAfterQueries.push(after);
				// Return 1 entry per page from 11..65 so 50 pages stop at entry 60 with hasMoreAfter=true!
				const nextId = after + 1;
				if (nextId <= 65) {
					return jsonResponse(200, {
						items: [makeEntry(nextId)],
						nextAfterEntry: nextId,
						hasMoreAfter: nextId < 65,
						hasMoreBefore: false,
					});
				}
				return jsonResponse(200, { items: [], hasMoreAfter: false, hasMoreBefore: false });
			}
			if (parsed.pathname.endsWith("/cloud/conversations/cc_cap")) {
				return jsonResponse(200, makeConversation({ id: "cc_cap", status: "running" }));
			}
			if (parsed.pathname.endsWith("/cloud/conversations")) {
				return jsonResponse(200, { items: [makeConversation({ id: "cc_cap", status: "running" })], nextCursor: null });
			}
			if (parsed.pathname.endsWith("/cloud/models")) return jsonResponse(200, { providers: [] });
			return jsonResponse(200, {});
		};

		let capCtrl!: CloudConversationsController;
		function CapHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_cap",
			});
			capCtrl = ctrl;
			return <output data-testid="cap-count">{ctrl.messages.length}</output>;
		}
		render(
			<ApiContext.Provider value={new PikaApi("/", capFetch)}>
				<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
					<CapHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		// First catch-up stops at 50-page cap (entries 1..60); live entry 66 stays buffered (confirmed cursor = 60, NOT 66!)
		await waitFor(() => expect(Number(screen.getByTestId("cap-count").textContent)).toBe(60), { timeout: 5_000 });
		await waitFor(() => expect(capCtrl.transportMode).toBe("dormant"));

		// Wake resumes strictly from afterEntry=60, fetches 61..65, then merges buffered 66 with zero gaps!
		act(() => {
			window.dispatchEvent(new Event("focus"));
		});
		await waitFor(() => expect(Number(screen.getByTestId("cap-count").textContent)).toBe(66), { timeout: 5_000 });
		expect(capCtrl.messages.map((m) => m.id)).toEqual(Array.from({ length: 66 }, (_, i) => i + 1));
		expect(capAfterQueries).toContain(60);
		await waitFor(() => expect(capSseAfter.length).toBeGreaterThanOrEqual(2));
		expect(capSseAfter[1]).toBe("66");
	});

	it("Opus P2-5: archiving a conversation does NOT pollute unloaded Archived query cache; clicking Archived within 15s fetches the full list", async () => {
		const activeConv = makeConversation({ id: "cc_to_arch", name: "Archive Me", archived: false });
		const olderArch1 = makeConversation({ id: "cc_arch_old_1", name: "Older Archived 1", archived: true });
		const olderArch2 = makeConversation({ id: "cc_arch_old_2", name: "Older Archived 2", archived: true });
		let archivedListFetches = 0;

		const mockFetch: typeof fetch = async (input, init) => {
			const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const parsed = new URL(rawUrl, "http://pika.test");
			const method = init?.method ?? "GET";
			if (method === "PATCH" && parsed.pathname.endsWith("/cloud/conversations/cc_to_arch")) {
				return jsonResponse(200, { ...activeConv, archived: true });
			}
			if (parsed.pathname.endsWith("/cloud/conversations")) {
				if (parsed.searchParams.get("archived") === "true") {
					archivedListFetches++;
					return jsonResponse(200, {
						items: [{ ...activeConv, archived: true }, olderArch1, olderArch2],
						nextCursor: "arch_page_2",
					});
				}
				return jsonResponse(200, { items: [activeConv], nextCursor: null });
			}
			if (parsed.pathname.endsWith("/cloud/models")) return jsonResponse(200, { providers: [] });
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		let latestCtrl!: CloudConversationsController;
		function ArchiveCacheHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
			});
			latestCtrl = ctrl;
			return <output data-testid="arch-cnt">{ctrl.conversations.length}</output>;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<ArchiveCacheHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		await waitFor(() => expect(screen.getByTestId("arch-cnt").textContent).toBe("1"));
		expect(archivedListFetches).toBe(0);

		// Archive `cc_to_arch` while Archived tab has NEVER been fetched
		await act(async () => {
			await latestCtrl.patchConversation("cc_to_arch", { archived: true }, { allowNonSelected: true });
		});
		expect(archivedListFetches).toBe(0);

		// Switch to Archived immediately (well within 15s staleTime) -> MUST fetch full server list + nextCursor!
		act(() => {
			latestCtrl.setShowArchived(true);
		});
		await waitFor(() => expect(archivedListFetches).toBe(1));
		await waitFor(() => expect(latestCtrl.conversations).toHaveLength(3));
		expect(latestCtrl.hasMoreConversations).toBe(true);
	});

	it("Opus P2-7, P2-8, P2-10: displays human-readable error message on data-cloud-error-banner, renders sidebar loading/error+retry states, and scopes exportNotice by conversationId", async () => {
		// 1) Opus P2-7: data-cloud-error-banner shows body.message while preserving machine code
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (init?.method === "POST" && url.includes("/messages")) {
				return jsonResponse(413, {
					error: "message_exceeds_context_window",
					message: "Estimated prompt tokens (20500) exceed model context window budget (19904)",
				});
			}
			if (url.includes("/events")) {
				return new Response("event: idle_close\ndata: {}\n\n", {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			if (url.includes("/messages")) return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			if (url.includes("/cloud/conversations/cc_err")) return jsonResponse(200, makeConversation({ id: "cc_err" }));
			if (url.includes("/cloud/conversations")) return jsonResponse(200, { items: [makeConversation({ id: "cc_err" })], nextCursor: null });
			if (url.includes("/cloud/models")) return jsonResponse(200, { providers: [] });
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		let errCtrl!: CloudConversationsController;
		function ErrHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_err",
			});
			errCtrl = ctrl;
			return <CloudConversationCanvas ctrl={ctrl} />;
		}
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
					<ErrHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);
		await waitFor(() => expect(errCtrl.activeDetail?.id).toBe("cc_err"));
		fireEvent.change(document.querySelector("[data-cloud-composer-input]")!, { target: { value: "Too big" } });
		fireEvent.click(document.querySelector("[data-cloud-send]")!);
		const banner = await waitFor(() => {
			const el = document.querySelector("[data-cloud-error-banner]");
			if (!el) throw new Error("missing error banner");
			return el;
		});
		expect(banner.textContent).toContain("Estimated prompt tokens (20500) exceed model context window budget (19904)");
		expect(errCtrl.actionErrorCode).toBe("message_exceeds_context_window");

		// 2) Opus P2-8: ConversationsSidebar renders loading and error+retry instead of "No cloud conversations yet"
		cleanup();
		const onRetryCloudList = vi.fn();
		const { rerender } = render(
			<ConversationsSidebar
				cloudEnabled
				conversations={[]}
				onSelect={vi.fn()}
				onNewConversation={vi.fn()}
				loading
				listError={null}
				onRetryList={onRetryCloudList}
			/>,
		);
		expect(document.querySelector("[data-cloud-conversations-loading]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-conversations-empty]")).toBeNull();

		rerender(
			<ConversationsSidebar
				cloudEnabled
				conversations={[]}
				onSelect={vi.fn()}
				onNewConversation={vi.fn()}
				loading={false}
				listError={new ApiError(503, "Cloud catalog unavailable")}
				onRetryList={onRetryCloudList}
			/>,
		);
		const errBox = document.querySelector("[data-cloud-conversations-error]")!;
		expect(errBox).not.toBeNull();
		expect(errBox.textContent).toContain("Cloud catalog unavailable");
		expect(document.querySelector("[data-cloud-conversations-empty]")).toBeNull();
		fireEvent.click(document.querySelector("[data-cloud-conversations-retry]")!);
		expect(onRetryCloudList).toHaveBeenCalledTimes(1);

		// 3) Opus P2-10: exportNotice renders ONLY when conversationId matches activeConversationId
		cleanup();
		const notice = {
			conversationId: "cc_exp_a",
			count: 3,
			sealedEntryId: 3,
			sha256: "a".repeat(64),
			incomplete: false,
			verified: true,
			verificationError: null,
		};
		const { rerender: rerenderNotice } = render(
			<CloudConversationCanvas
				ctrl={makeController({
					selectedId: "cc_exp_a",
					activeDetail: makeConversation({ id: "cc_exp_a" }),
					exportNotice: notice,
				})}
			/>,
		);
		expect(document.querySelector("[data-cloud-export-notice]")).not.toBeNull();

		rerenderNotice(
			<CloudConversationCanvas
				ctrl={makeController({
					selectedId: "cc_exp_b",
					activeDetail: makeConversation({ id: "cc_exp_b" }),
					exportNotice: notice,
				})}
			/>,
		);
		expect(document.querySelector("[data-cloud-export-notice]")).toBeNull();
	});

	it("Opus P2-9: treats SSE purged event and HTTP 410 conversation_deleted as terminal (stops SSE, removes from list, deselects cleanly)", async () => {
		const convPurged = makeConversation({ id: "cc_purged", name: "Will Be Purged" });
		const conv410 = makeConversation({ id: "cc_gone", name: "Already Deleted" });
		let purgedEventCalls = 0;
		let goneEventCalls = 0;
		const navHistory: Array<string | undefined> = [];

		const mockFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/cc_purged/events")) {
				purgedEventCalls++;
				return new Response('event: purged\ndata: {"conversationId":"cc_purged"}\n\n', {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			if (url.includes("/cc_gone/events")) {
				goneEventCalls++;
				return jsonResponse(410, { error: "conversation_deleted", message: "Conversation has been purged" });
			}
			if (url.includes("/messages")) return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			if (url.includes("/cloud/conversations/cc_purged")) return jsonResponse(200, convPurged);
			if (url.includes("/cloud/conversations/cc_gone")) return jsonResponse(200, conv410);
			if (url.includes("/cloud/conversations")) return jsonResponse(200, { items: [convPurged, conv410], nextCursor: null });
			if (url.includes("/cloud/models")) return jsonResponse(200, { providers: [] });
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		let latestCtrl!: CloudConversationsController;
		function PurgedHarness({ routeId }: { routeId?: string }) {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
				routeConversationId: routeId,
				onNavigateCloud: (id) => navHistory.push(id),
			});
			latestCtrl = ctrl;
			return <output data-testid="sel">{ctrl.selectedId ?? "none"}</output>;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<PurgedHarness routeId="cc_purged" />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		// 1) SSE `purged` removes cc_purged, closes stream without reconnecting, and deselects cleanly
		await waitFor(() => expect(screen.getByTestId("sel").textContent).toBe("none"));
		expect(latestCtrl.draftMode).toBe(true);
		expect(latestCtrl.transportMode).toBe("closed");
		expect(latestCtrl.conversations.some((c) => c.id === "cc_purged")).toBe(false);
		expect(purgedEventCalls).toBe(1);
		expect(navHistory.at(-1)).toBeUndefined();

		// 2) Select cc_gone -> `/events` returns 410 conversation_deleted -> terminal, zero retry loop, removed & deselected!
		act(() => {
			latestCtrl.selectConversation("cc_gone");
		});
		await waitFor(() => expect(goneEventCalls).toBe(1));
		await waitFor(() => expect(screen.getByTestId("sel").textContent).toBe("none"));
		expect(latestCtrl.draftMode).toBe(true);
		expect(latestCtrl.transportMode).toBe("closed");
		expect(latestCtrl.conversations.some((c) => c.id === "cc_gone")).toBe(false);
		expect(goneEventCalls).toBe(1);
	});

	it("Opus P2-11: keeps create Idempotency-Key stable across text edits after a lost create response (changes only when create parameters change)", async () => {
		const createKeys: Array<string | null> = [];
		const messageReqIds: string[] = [];
		let createAttempt = 0;

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const headers = new Headers(init?.headers);
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			if (method === "POST" && url.endsWith("/cloud/conversations")) {
				createAttempt++;
				createKeys.push(headers.get("Idempotency-Key"));
				if (createAttempt === 1 || createAttempt === 3) {
					throw new TypeError("Failed to fetch");
				}
				return jsonResponse(201, makeConversation({ id: `cc_k_${createAttempt}` }));
			}
			if (method === "POST" && url.includes("/messages")) {
				messageReqIds.push(String(body?.requestId ?? ""));
				return jsonResponse(202, {
					ok: true,
					accepted: true,
					submissionId: "1",
					requestId: String(body?.requestId ?? ""),
					status: "running",
				});
			}
			if (url.includes("/events"))
				return new Response("event: idle_close\ndata: {}\n\n", { status: 200, headers: { "Content-Type": "text/event-stream" } });
			if (url.includes("/messages")) return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			if (url.includes("/cloud/conversations/cc_k_")) return jsonResponse(200, makeConversation({ id: "cc_k_2" }));
			if (url.includes("/cloud/conversations")) return jsonResponse(200, { items: [], nextCursor: null });
			if (url.includes("/cloud/models")) return jsonResponse(200, { providers: [] });
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		let latestCtrl!: CloudConversationsController;
		function IdemEditHarness() {
			const ctrl = useCloudConversations({ enabled: true, capabilities: caps, client: null, socketStatus: "open" });
			latestCtrl = ctrl;
			return null;
		}
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
					<IdemEditHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		// 1) Lost create response on attempt #1
		await act(async () => {
			await expect(
				latestCtrl.createAndSend({ message: "Original wording", provider: "magpie", model: "claude-sonnet-5-5" }),
			).rejects.toThrow(/Failed to fetch/i);
		});
		// 2) User edits ONLY the text -> MUST reuse exact Idempotency-Key (no orphan conversation!)
		await act(async () => {
			await latestCtrl.createAndSend({ message: "Edited wording", provider: "magpie", model: "claude-sonnet-5-5" });
		});
		expect(createKeys).toHaveLength(2);
		expect(createKeys[1]).toBe(createKeys[0]);
		expect(messageReqIds).toHaveLength(1);

		// 3) New draft: lost create response -> user changes model -> MUST mint a NEW Idempotency-Key
		act(() => {
			latestCtrl.startNewDraft();
		});
		await act(async () => {
			await expect(latestCtrl.createAndSend({ message: "Try model A", provider: "magpie", model: "claude-sonnet-5-5" })).rejects.toThrow(
				/Failed to fetch/i,
			);
		});
		await act(async () => {
			await latestCtrl.createAndSend({ message: "Try model B", provider: "magpie", model: "gpt-6.2-astra" });
		});
		expect(createKeys).toHaveLength(4);
		expect(createKeys[3]).not.toBe(createKeys[2]);
	});

	it("Astra P2-03: streams NDJSON exports & local backups via ReadableStream with incremental SHA-256 (zero response.text() or full ArrayBuffer copy)", async () => {
		// 1) Cross-check StreamingSha256 against WebCrypto across boundary lengths & fragmented chunks
		const encoder = new TextEncoder();
		for (const sample of [
			"",
			"a",
			"x".repeat(55),
			"x".repeat(56),
			"x".repeat(63),
			"x".repeat(64),
			"x".repeat(65),
			"x".repeat(128),
			"🚀 Pika Cloud NDJSON 导出 — ".repeat(173),
		]) {
			const bytes = encoder.encode(sample);
			const subtleBuf = await globalThis.crypto.subtle.digest("SHA-256", bytes);
			const webCryptoHex = Array.from(new Uint8Array(subtleBuf), (b) => b.toString(16).padStart(2, "0")).join("");

			// Feed in odd 7-byte chunks to exercise partial-block boundary stitching
			const hasher = new StreamingSha256();
			for (let off = 0; off < bytes.byteLength; off += 7) {
				hasher.update(bytes.subarray(off, Math.min(bytes.byteLength, off + 7)));
			}
			expect(hasher.digestHex()).toBe(webCryptoHex);
		}

		// 2) Streaming HTTP export reads ReadableStream chunk-by-chunk, NEVER calls response.text(), builds Blob from chunks
		const line1 = '{"type":"session","id":"cc_stream_exp"}\n';
		const line2 = `{"type":"message","content":"${"chunked-data-".repeat(200)}"}\n`;
		const fullNdjson = line1 + line2;
		const fullBytes = encoder.encode(fullNdjson);
		const expectedSha = await computeCloudExportSha256(fullNdjson);

		const textSpy = vi.fn(() => {
			throw new Error("response.text() MUST NOT be called on streaming export!");
		});
		const streamFetch: typeof fetch = async () => {
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					// Emit in small 113-byte chunks
					for (let off = 0; off < fullBytes.byteLength; off += 113) {
						controller.enqueue(fullBytes.slice(off, Math.min(fullBytes.byteLength, off + 113)));
					}
					controller.close();
				},
			});
			const resp = new Response(body, {
				status: 200,
				headers: {
					"Content-Type": "application/x-ndjson",
					"X-Pika-Export-Sealed-Entry-Id": "2",
					"X-Pika-Export-Count": "2",
					"X-Pika-Export-Sha256": expectedSha,
					"X-Pika-Export-Incomplete": "0",
				},
			});
			Object.defineProperty(resp, "text", { value: textSpy });
			return resp;
		};

		const client = new CloudApiClient(new PikaApi("/", streamFetch));
		const exp = await client.exportConversation("cc_stream_exp");
		expect(textSpy).not.toHaveBeenCalled();
		expect(exp.ndjson).toBeUndefined();
		expect(exp.computedSha256).toBe(expectedSha);
		expect(exp.byteLength).toBe(fullBytes.byteLength);
		expect(exp.blob).toBeInstanceOf(Blob);
		expect(await exp.blob!.text()).toBe(fullNdjson);

		const verified = await verifyCloudExportResult(exp, {
			sealedEntryId: 2,
			sealedSha256: expectedSha,
			sealedEntryCount: 2,
			sealedInboxCount: 0,
		});
		expect(verified).toEqual({
			verified: true,
			sealedEntryId: 2,
			sealedSha256: expectedSha,
			count: 2,
		});
	});

	it("renders sealPending conversations as read-only with confirmation banner and blocks plain delete (Opus R4 P2-8)", async () => {
		const pendingConv = makeConversation({
			id: "cc_seal_pending_ui",
			name: "Pending Seal Thread",
			lifecycleState: "active",
			sealPending: true,
		});
		const mockFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/cloud/conversations/cc_seal_pending_ui/messages")) {
				return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			}
			if (url.includes("/cloud/conversations/cc_seal_pending_ui/events")) {
				return new Response("event: idle_close\ndata: {}\n\n", {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			if (url.includes("/cloud/conversations/cc_seal_pending_ui")) {
				return jsonResponse(200, pendingConv);
			}
			if (url.includes("/cloud/conversations")) {
				return jsonResponse(200, { items: [pendingConv], nextCursor: null });
			}
			if (url.includes("/cloud/models")) {
				return jsonResponse(200, { providers: [], models: [] });
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		let latestCtrl!: CloudConversationsController;
		function SealPendingHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "open",
			});
			latestCtrl = ctrl;
			return <CloudConversationCanvas ctrl={ctrl} />;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<SealPendingHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		await waitFor(() => expect(latestCtrl.conversations.length).toBe(1));
		act(() => {
			latestCtrl.selectConversation("cc_seal_pending_ui");
		});

		await waitFor(() => expect(document.querySelector("[data-cloud-seal-pending-banner]")).not.toBeNull());
		expect(document.querySelector("[data-cloud-seal-pending-banner]")?.textContent).toContain("Sealing confirmation in progress");
		// Read-only mode replaces live composer and disables plain delete while sealPending is active
		expect(document.querySelector("[data-cloud-composer-input]")).toBeNull();
		const delBtn = document.querySelector<HTMLButtonElement>("[data-cloud-readonly-delete]");
		expect(delBtn?.disabled).toBe(true);
	});

	it("opens Cloud model picker on hover over the model button, fetches /api/v1/cloud/quota, and shows per-model quota badges without any node", async () => {
		let quotaCalls = 0;
		const futureReset = Date.now() + 2 * 3_600_000;
		const mockFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/cloud/conversations")) {
				return jsonResponse(200, { items: [], nextCursor: null });
			}
			if (url.includes("/cloud/models")) {
				return jsonResponse(200, {
					providers: [
						{
							id: "magpie",
							providerId: "magpie",
							name: "Cloud Magpie",
							configured: true,
							models: [
								{ id: "gpt-6.3-astra", name: "GPT-6.3 Astra", reasoning: true, contextWindow: 1_000_000 },
								{ id: "grok-4.7@500k", name: "Grok 4.7 @ 500k", reasoning: true, contextWindow: 500_000 },
							],
						},
					],
					models: [
						{ id: "gpt-6.3-astra", name: "GPT-6.3 Astra", provider: "magpie", reasoning: true, contextWindow: 1_000_000 },
						{ id: "grok-4.7@500k", name: "Grok 4.7 @ 500k", provider: "magpie", reasoning: true, contextWindow: 500_000 },
					],
				});
			}
			if (url.includes("/cloud/quota")) {
				quotaCalls += 1;
				return jsonResponse(200, {
					fetchedAt: Date.now(),
					groups: [
						{
							provider: "codex",
							models: ["gpt-6.3-astra"],
							catalogModelIds: ["codex/gpt-6.3-astra", "gpt-6.3-astra"],
							shared: true,
							note: "Account quota shared across models.",
							cards: [{ label: "Subscription 1", windows: [{ label: "Weekly", remaining: 56, resetsAt: futureReset }] }],
						},
						{
							provider: "grok",
							models: ["grok-4.7@500k"],
							catalogModelIds: ["grok/grok-4.7@500k", "grok-4.7@500k"],
							shared: true,
							note: "Account quota shared across models.",
							cards: [{ label: "Subscription 1", windows: [{ label: "Weekly", remaining: 14, resetsAt: futureReset }] }],
						},
					],
				});
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		function HoverQuotaHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "closed",
			});
			return <CloudConversationCanvas ctrl={ctrl} />;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<HoverQuotaHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		await waitFor(() => expect(document.querySelector("[data-cloud-model-trigger]")?.textContent).toContain("GPT-6.3 Astra"));
		expect(quotaCalls).toBe(0);

		// Hovering the model trigger opens the popover automatically and loads /api/v1/cloud/quota.
		const triggerWrap = document.querySelector("[data-cloud-model-trigger]")!.parentElement!;
		fireEvent.mouseEnter(triggerWrap);

		await waitFor(() => expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull());
		await waitFor(() => {
			expect(document.querySelector("[data-model-row='magpie/gpt-6.3-astra'] [data-model-quota]")?.textContent).toBe("56%");
			expect(document.querySelector("[data-model-row='magpie/grok-4.7@500k'] [data-model-quota]")?.textContent).toBe("14%");
		});
		expect(quotaCalls).toBe(1);
	});

	it("surfaces /api/v1/cloud/models failures with retry controls instead of silently showing empty Select model, and tolerates 404 /api/v1/cloud/quota", async () => {
		let modelAttempts = 0;
		const mockFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/cloud/conversations")) {
				return jsonResponse(200, { items: [], nextCursor: null });
			}
			if (url.includes("/cloud/models")) {
				modelAttempts += 1;
				if (modelAttempts === 1) {
					return jsonResponse(502, { error: "upstream_error", message: "upstream Magpie returned HTTP 502" });
				}
				return jsonResponse(200, {
					providers: [
						{
							id: "magpie",
							providerId: "magpie",
							name: "Cloud Magpie",
							configured: true,
							models: [{ id: "gpt-6.3-astra", name: "GPT-6.3 Astra", reasoning: true }],
						},
					],
					models: [{ id: "gpt-6.3-astra", name: "GPT-6.3 Astra", provider: "magpie", reasoning: true }],
				});
			}
			if (url.includes("/cloud/quota")) {
				return jsonResponse(404, { error: "not_found" });
			}
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse"]);
		function ModelsErrorHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				client: null,
				socketStatus: "closed",
			});
			return <CloudConversationCanvas ctrl={ctrl} onOpenCloudSettings={vi.fn()} />;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<ModelsErrorHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		await waitFor(() => expect(document.querySelector("[data-cloud-models-error]")?.textContent).toContain("HTTP 502"));
		fireEvent.click(document.querySelector("[data-cloud-retry-models]")!);
		await waitFor(() => expect(document.querySelector("[data-cloud-model-trigger]")?.textContent).toContain("GPT-6.3 Astra"));

		// Opening picker against an N-1 server returning 404 on /api/v1/cloud/quota degrades cleanly without errors.
		fireEvent.click(document.querySelector("[data-cloud-model-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-model-picker-popover]")).not.toBeNull());
		expect(document.querySelector("[data-model-quota]")).toBeNull();
	});
});

// ---------------------------------------------------------------------------------------------------------------
// Wave B3: unified composer — Send stays pinned bottom-right, Tools collapse into one popover,
// and the project scope lives on a quiet exterior rail (never a bare floating Manage text).
// ---------------------------------------------------------------------------------------------------------------

describe("Wave B3 unified Cloud composer", () => {
	it("pins Send bottom-right on ComposerSubmitButton, keeps Service tier and Translate inline, and confines Tools to a calm three-row popover", async () => {
		const onOpenProjectManager = vi.fn();
		const ctrl = makeController({ draftMode: true, selectedId: undefined, activeDetail: undefined, activeSummary: undefined });
		render(
			<CloudConversationCanvas
				ctrl={ctrl}
				logicalProjects={[
					{
						id: "proj_alpha",
						name: "Alpha",
						color: null,
						createdAt: "2026-01-01T00:00:00Z",
						updatedAt: "2026-01-01T00:00:00Z",
						repos: [],
					} as never,
				]}
				onOpenProjectManager={onOpenProjectManager}
			/>,
		);

		// Send is the canonical round submit and never wraps: shrink-0 on the submit slot.
		const send = document.querySelector<HTMLButtonElement>("[data-cloud-send]")!;
		expect(send.getAttribute("data-slot")).toBe("composer-submit");
		expect(send.className).toContain("shrink-0");
		expect(document.querySelector("[data-slot='composer-frame']")).not.toBeNull();
		expect(document.querySelector("[data-slot='composer-controls']")).not.toBeNull();

		// High-frequency row: attach/model/thinking + inline Service tier + one Tools trigger; Translate stays inline on the right.
		expect(document.querySelector("[data-cloud-service-tier]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-language-picker] [data-language-picker]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-tools-trigger]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-tool='web']")).toBeNull();
		fireEvent.click(document.querySelector("[data-cloud-tools-trigger]")!);
		const toolsPopover = document.querySelector("[data-cloud-tools-popover]")!;
		expect(toolsPopover.querySelectorAll("[data-cloud-tool]")).toHaveLength(3);
		expect(toolsPopover.querySelector("[data-cloud-tool='web']")).not.toBeNull();
		expect(toolsPopover.querySelector("[data-cloud-tool='memory']")).not.toBeNull();
		expect(toolsPopover.querySelector("[data-cloud-tool='mcp']")).not.toBeNull();
		expect(toolsPopover.querySelector("[data-cloud-service-tier]")).toBeNull();
		expect(toolsPopover.querySelector("[data-cloud-tier-option]")).toBeNull();
		expect(toolsPopover.querySelector("[data-language-picker]")).toBeNull();
		expect(toolsPopover.querySelector("[data-cloud-tools-caption]")).toBeNull();

		// Project scope sits on the quiet exterior rail below the composer; Manage lives
		// inside the selector popover footer — never as bare floating text beside it.
		const rail = document.querySelector("[data-cloud-project-rail]")!;
		expect(rail).not.toBeNull();
		expect(rail.textContent).toContain("Unscoped");
		expect(document.querySelector("[data-project-context-manage]")).toBeNull();
		fireEvent.click(document.querySelector("[data-project-context-select]")!);
		const manage = await waitFor(() => document.querySelector<HTMLButtonElement>("[data-project-context-manage]")!);
		expect(manage.textContent).toBe("Manage projects…");
		fireEvent.click(manage);
		expect(onOpenProjectManager).toHaveBeenCalledTimes(1);
	});

	it("skips the padded composer dock when a read-only draft has no actions or errors", () => {
		const ctrl = makeController({
			cloudMode: { enabled: true, acceptNew: false, drainMode: false, pauseExec: false },
			drainMode: false,
			pauseExec: false,
			acceptNew: false,
			canSeal: false,
			draftMode: true,
			selectedId: undefined,
			activeDetail: undefined,
			activeSummary: undefined,
			actionError: null,
		});
		render(<CloudConversationCanvas ctrl={ctrl} />);
		expect(document.querySelector("[data-cloud-draft-empty]")).not.toBeNull();
		expect(document.querySelector("[data-cloud-readonly-composer]")).toBeNull();
		expect(document.querySelector("[data-cloud-composer-dock]")).toBeNull();
	});

	it("renders Cloud Tools locks and toggles without a permanent explanatory footer caption", () => {
		const ctrl = makeController({
			activeDetail: makeConversation({
				dataAccessMode: "private_memory",
				tools: { memory: true, web: false, mcp: false },
			}),
		});
		render(<CloudConversationCanvas ctrl={ctrl} />);
		fireEvent.click(document.querySelector("[data-cloud-tools-trigger]")!);
		const popover = document.querySelector("[data-cloud-tools-popover]")!;
		expect(popover.querySelectorAll("[data-cloud-tool]")).toHaveLength(3);
		expect(popover.querySelector("[data-cloud-tool='web']")?.getAttribute("data-locked")).toBe("true");
		expect(popover.querySelector("[data-cloud-tool='mcp']")?.getAttribute("data-locked")).toBe("true");
		expect(popover.querySelector("[data-cloud-tool='memory']")?.getAttribute("data-locked")).toBeNull();
		expect(popover.querySelector("[data-cloud-tools-caption]")).toBeNull();
		expect(popover.textContent).not.toContain("Private Memory locked");
	});

	it("switches service tier and response language through their own inline controls with intact PATCH payloads", async () => {
		const patchConversation = vi.fn(async () =>
			makeConversation({ id: "cc_toolbar", serviceTier: "fast", language: "English" }),
		);
		const ctrl = makeController({
			activeDetail: makeConversation({ id: "cc_toolbar", serviceTier: "standard", language: null }),
			selectedId: "cc_toolbar",
			activeSummary: makeConversation({ id: "cc_toolbar", serviceTier: "standard", language: null }),
			patchConversation,
		});
		render(<CloudConversationCanvas ctrl={ctrl} />);

		const tierTrigger = document.querySelector<HTMLButtonElement>("[data-cloud-service-tier]")!;
		expect(tierTrigger.getAttribute("data-tier-value")).toBe("standard");
		expect(tierTrigger.textContent).toContain("Standard");
		fireEvent.click(tierTrigger);
		const standardOption = await waitFor(() => document.querySelector("[data-cloud-tier-option='standard']")!);
		const fastOption = document.querySelector("[data-cloud-tier-option='fast']")!;
		expect(standardOption.getAttribute("role")).toBe("menuitemradio");
		expect(standardOption.getAttribute("aria-checked")).toBe("true");
		expect(fastOption.getAttribute("role")).toBe("menuitemradio");
		expect(fastOption.getAttribute("aria-checked")).toBe("false");
		fireEvent.click(fastOption);
		await waitFor(() => expect(patchConversation).toHaveBeenCalledWith("cc_toolbar", { serviceTier: "fast" }));

		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-cloud-language-picker] [data-language-picker]")!);
		fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>("[data-language-option='English']")!));
		await waitFor(() => expect(patchConversation).toHaveBeenCalledWith("cc_toolbar", { language: "English" }));
		expect(patchConversation).toHaveBeenCalledTimes(2);
	});

	it("hides the language picker while a cloud turn is running, matching Agent ComposerDock", () => {
		const runningDetail = makeConversation({ id: "cc_running", status: "running", language: "Português (Brasil)" });
		const ctrl = makeController({
			activeDetail: runningDetail,
			selectedId: "cc_running",
			activeSummary: runningDetail,
		});
		render(<CloudConversationCanvas ctrl={ctrl} />);
		expect(document.querySelector("[data-cloud-language-picker]")).toBeNull();
		expect(document.querySelector("[data-cloud-delivery-trigger]")).not.toBeNull();
	});

	it("shows only context, tokens and cost in the Cloud usage strip and reaches those panels from both states", async () => {
		const detail = makeConversation({
			id: "cc_usage",
			usage: {
				models: {
					"magpie/claude-sonnet-5-5": {
						input: 52_400,
						output: 8_320,
						cacheRead: 418_000,
						cacheWrite: 24_000,
						totalTokens: 502_720,
						cost: { input: 0.06, output: 0.09, cacheRead: 0.22, cacheWrite: 0.05, total: 0.42 },
					},
				},
				tools: {},
			},
			contextUsage: { tokens: 96_400, contextWindow: 1_000_000, percent: 10 },
		});
		const ctrl = makeController({
			activeDetail: detail,
			selectedId: "cc_usage",
			activeSummary: detail,
		});
		const { container } = render(<CloudConversationCanvas ctrl={ctrl} />);
		const composer = container.querySelector("[data-cloud-composer]")!;
		expect(composer.querySelector("[data-hud-variant='strip']")).not.toBeNull();
		expect(composer.querySelector("[data-hud-variant='strip']")?.className).toContain("@max-[480px]:hidden");
		expect(composer.querySelector("[data-hud-variant='ring']")?.className).toContain("@[480px]:hidden");
		expect(composer.querySelector("[data-hud-ctx-pct]")?.textContent).toBe("10%");
		expect(composer.querySelector("[data-hud-total-tokens]")?.textContent).toBe("502.7k");
		expect(composer.querySelector("[data-hud-cost]")?.textContent).toBe("$0.42");
		expect(composer.querySelector("[data-hud-tokens-trigger]")?.getAttribute("aria-label")).toContain("conversation token breakdown");
		expect(composer.querySelector("[data-hud-tokens-trigger]")?.getAttribute("aria-label")).toContain("502.7k");
		for (const absent of [
			"[data-hud-tps]",
			"[data-hud-ttft]",
			"[data-hud-wf-trigger]",
			"[data-hud-tools-trigger]",
		])
			expect(composer.querySelector(absent), absent).toBeNull();
		expect(composer.querySelector("[data-hud-telemetry-trigger]")).not.toBeNull();
		expect(composer.querySelector("[data-hud-tokens-trigger]")).not.toBeNull();
		expect(composer.querySelector("[data-hud-cost-trigger]")).not.toBeNull();

		fireEvent.click(composer.querySelector("[data-hud-telemetry-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-hud-telemetry-popover]")).not.toBeNull());
		expect(document.querySelector("[data-hud-context-breakdown]")?.textContent).toContain("Active context");
		fireEvent.click(composer.querySelector("[data-hud-telemetry-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-hud-telemetry-popover]")).toBeNull());

		fireEvent.click(composer.querySelector("[data-hud-tokens-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-hud-token-popover]")).not.toBeNull());
		expect(document.querySelector("[data-hud-token-breakdown]")?.textContent).toContain("Cached Read");
		expect(document.querySelector("[data-hud-token-breakdown]")?.textContent).toContain("Conversation total");
		fireEvent.click(composer.querySelector("[data-hud-tokens-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-hud-token-popover]")).toBeNull());

		fireEvent.click(composer.querySelector("[data-hud-cost-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-hud-cost-popover]")).not.toBeNull());
		const costPanel = document.querySelector("[data-hud-cost-breakdown]")!;
		expect(costPanel.textContent).toContain("Conversation total");
		expect(costPanel.textContent).toContain("Cached Write");
		expect(costPanel.textContent).toContain("$0.42");
		expect(costPanel.textContent).not.toContain("Cache Savings");
		fireEvent.click(composer.querySelector("[data-hud-cost-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-hud-cost-popover]")).toBeNull());

		fireEvent.click(composer.querySelector("[data-hud-collapse]")!);
		expect(composer.querySelector("[data-hud-context-ring]")).not.toBeNull();
		expect(composer.querySelector("[data-hud-variant='strip']")).toBeNull();
		fireEvent.click(composer.querySelector("[data-hud-telemetry-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-hud-ring-switcher]")).not.toBeNull());
		expect(document.querySelector("[data-hud-ring-panel='waterfall']")).toBeNull();
		expect(document.querySelector("[data-hud-ring-panel='tools']")).toBeNull();
		expect(document.querySelector("[data-hud-ring-panel='tokens']")).not.toBeNull();
		expect(document.querySelector("[data-hud-ring-panel='cost']")).not.toBeNull();
		expect(document.querySelector("[data-hud-ring-panel='context']")).not.toBeNull();

		fireEvent.click(document.querySelector("[data-hud-ring-panel='cost']")!);
		await waitFor(() => expect(document.querySelector("[data-hud-cost-popover]")).not.toBeNull());
		expect(document.querySelector("[data-hud-cost-breakdown]")?.textContent).toContain("$0.42");
		const showStrip = document.querySelector<HTMLButtonElement>("[data-hud-show-strip]")!;
		expect(showStrip).not.toBeNull();
		fireEvent.click(showStrip);
		expect(composer.querySelector("[data-hud-variant='strip']")).not.toBeNull();
	});

	it("sums real UsageDoc model buckets across a model switch and leaves cost out when it was not reported", async () => {
		const detail = makeConversation({
			id: "cc_real_usage",
			usage: {
				models: {
					"magpie/claude-sonnet-5-5": {
						input: 2_000,
						output: 800,
						cacheRead: 150,
						cacheWrite: 50,
						totalTokens: 3_000,
						cost: { input: 0.01, output: 0.02, cacheRead: 0.003, cacheWrite: 0.002, total: 0.035 },
					},
					"openai/gpt-6.2-astra": {
						input: 600,
						output: 300,
						cacheRead: 100,
						cacheWrite: 0,
						totalTokens: 1_000,
						cost: { input: 0.005, output: 0.01, cacheRead: 0.001, cacheWrite: 0, total: 0.016 },
					},
				},
				tools: {},
			},
			contextUsage: { tokens: 1_000, contextWindow: 10_000, percent: 10 },
		});
		const ctrl = makeController({ activeDetail: detail, selectedId: "cc_real_usage", activeSummary: detail });
		const view = render(<CloudConversationCanvas ctrl={ctrl} />);
		const composer = view.container.querySelector("[data-cloud-composer]")!;
		expect(composer.querySelector("[data-hud-total-tokens]")?.textContent).toBe("4.0k");
		expect(composer.querySelector("[data-hud-cost]")?.textContent).toBe("$0.051");
		fireEvent.click(composer.querySelector("[data-hud-cost-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-hud-cost-popover]")).not.toBeNull());
		const costText = document.querySelector("[data-hud-cost-breakdown]")?.textContent ?? "";
		expect(costText).toContain("Conversation total");
		expect(costText).toContain("$0.051");
		expect(costText).toContain("Cached Read");
		view.unmount();

		const noCostDetail = makeConversation({
			id: "cc_no_cost",
			usage: { models: { "magpie/claude-sonnet-5-5": { input: 10, output: 5, totalTokens: 15 } }, tools: {} },
			contextUsage: { tokens: 100, contextWindow: 1_000, percent: 10 },
		});
		const noCostCtrl = makeController({ activeDetail: noCostDetail, selectedId: "cc_no_cost", activeSummary: noCostDetail });
		const noCostView = render(<CloudConversationCanvas ctrl={noCostCtrl} />);
		const noCostComposer = noCostView.container.querySelector("[data-cloud-composer]")!;
		expect(noCostComposer.querySelector("[data-hud-total-tokens]")?.textContent).toBe("15");
		expect(noCostComposer.querySelector("[data-hud-cost-trigger]")).toBeNull();
	});

	it("leaves cost and tokens out of the Cloud usage strip when the server sends only context", () => {
		const detail = makeConversation({
			id: "cc_ctx_only",
			contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
		});
		const ctrl = makeController({
			activeDetail: detail,
			selectedId: "cc_ctx_only",
			activeSummary: detail,
		});
		const { container } = render(<CloudConversationCanvas ctrl={ctrl} />);
		const composer = container.querySelector("[data-cloud-composer]")!;
		expect(composer.querySelector("[data-hud-context-map]")).not.toBeNull();
		expect(composer.querySelector("[data-hud-ctx-pct]")?.textContent).toBe("25%");
		for (const absent of [
			"[data-hud-tokens-trigger]",
			"[data-hud-cost-trigger]",
			"[data-hud-wf-trigger]",
			"[data-hud-tools-trigger]",
		])
			expect(composer.querySelector(absent), absent).toBeNull();
	});

	it("forwards draft service tier and response language on createAndSend", async () => {
		const createAndSend = vi.fn(async () => makeConversation({ id: "cc_created" }));
		const ctrl = makeController({
			draftMode: true,
			selectedId: undefined,
			activeDetail: undefined,
			activeSummary: undefined,
			createAndSend,
		});
		render(<CloudConversationCanvas ctrl={ctrl} />);

		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-cloud-service-tier]")!);
		fireEvent.click(await waitFor(() => document.querySelector("[data-cloud-tier-option='fast']")!));
		expect(document.querySelector("[data-cloud-service-tier]")?.getAttribute("data-tier-value")).toBe("fast");

		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-language-picker]")!);
		fireEvent.click(await waitFor(() => document.querySelector<HTMLButtonElement>("[data-language-option='English']")!));
		expect(document.querySelector("[data-language-picker]")?.getAttribute("data-active-language")).toBe("English");

		fireEvent.change(document.querySelector("[data-cloud-composer-input]")!, { target: { value: "Hello cloud" } });
		fireEvent.click(document.querySelector("[data-cloud-send]")!);
		await waitFor(() => expect(createAndSend).toHaveBeenCalledTimes(1));
		expect(createAndSend).toHaveBeenCalledWith(expect.objectContaining({ message: "Hello cloud", serviceTier: "fast", language: "English" }));
	});
});
