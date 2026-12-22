import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudConversationCanvas, resolveCloudDraftModel } from "../src/cloud/CloudConversationCanvas";
import {
	availableInputContextWindow,
	CLOUD_IDLE_WIRE_BUDGET_BYTES,
	CLOUD_MAX_IMAGE_BASE64_BYTES,
	CLOUD_QUEUED_WIRE_BUDGET_BYTES,
	deriveCloudMaxTokens,
	downscaleCloudImage,
	estimateCloudMessageWireBytes,
	estimateCloudSendBudget,
} from "../src/cloud/imageDownscaler";
import type { CloudConversationsController } from "../src/cloud/useCloudConversations";
import {
	canContinueCloudStatus,
	isActiveCloudStatus,
	useCloudConversations,
} from "../src/cloud/useCloudConversations";
import {
	CloudMagpieSettingsSection,
	CloudMcpSettingsSection,
	CloudProvidersSettingsSection,
} from "../src/components/settings/CloudSettingsSections";
import { PublishingDataSection } from "../src/components/settings/SettingsSections";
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
	DEFAULT_CLOUD_TOOLS,
	extractCloudSessionActiveError,
	extractLiveStreamFromSnapshot,
	isValidCloudRequestId,
	mapCloudStatusToAgentRunState,
	matchesVerifiedCloudExport,
	normalizeCloudMessageEntry,
	sanitizeCloudModelMetaHints,
	toWellFormedString,
	validateCloudHttpsOrigin,
	validateCloudProviderModelLimits,
	verifyCloudExportResult,
	verifyLocalCloudBackupFile,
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
import type { CloudCapability, CloudMode, Health, SessionSummary } from "../src/lib/types";
import { buildNodesSnapshot, createNodeEntry } from "../src/nodes/client/trust";
import { LearnedSlashCommandsStore } from "../src/nodes/slash-commands";
import { NodeSocket } from "../src/nodes/socket";
import { ConversationsSidebar } from "../src/nodes/workspace/ConversationsView";
import { saveLastSelection } from "../src/nodes/workspace/modelPreferences";
import { CloudRuntimeBadge, SessionManageActions } from "../src/session/manage";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

function makeConversation(overrides: Partial<CloudConversationDetail> = {}): CloudConversationDetail {
	return {
		id: "cc_01",
		lifecycleState: "active",
		dataAccessMode: "unrestricted",
		name: "Architecture Review",
		nameSource: "owner",
		provider: "magpie",
		model: "claude-sonnet-5-5",
		thinking: "medium",
		serviceTier: "standard",
		language: null,
		tools: { ...DEFAULT_CLOUD_TOOLS },
		sessionId: "sess-cloud-01",
		pinned: false,
		archived: false,
		status: "idle",
		lastError: null,
		archiveState: "ok",
		createdAt: 1_798_000_000_000,
		updatedAt: 1_798_000_100_000,
		lastTurnAt: 1_798_000_100_000,
		...overrides,
	};
}

function makeController(overrides: Partial<CloudConversationsController> = {}): CloudConversationsController {
	const detail = overrides.activeDetail ?? makeConversation();
	const verifiedExports = overrides.verifiedExports ?? {};
	return {
		enabled: true,
		capabilities: new Set<CloudCapability>(["messages", "sse", "memory", "web", "images", "drain"]),
		cloudMode: undefined,
		drainMode: false,
		pauseExec: false,
		acceptNew: true,
		canSeal: false,
		conversations: [detail],
		showArchived: false,
		setShowArchived: vi.fn(),
		hasMoreConversations: false,
		loadingMoreConversations: false,
		loadMoreConversations: vi.fn(async () => {}),
		loadingList: false,
		listError: null,
		models: {
			providers: [
				{
					providerId: "magpie",
					name: "Cloud Magpie",
					configured: true,
					models: [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, contextWindow: 200_000 }],
				},
			],
			models: [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "magpie", reasoning: true, contextWindow: 200_000 }],
		},
		loadingModels: false,
		selectedId: detail.id,
		draftMode: false,
		activeSummary: detail,
		activeDetail: detail,
		messages: [],
		hasMoreBefore: false,
		loadingDetail: false,
		loadingMore: false,
		streaming: { text: "", thinking: "", activeTools: [] },
		transportMode: "sse",
		sending: false,
		compacting: false,
		repairing: false,
		sealing: false,
		exporting: false,
		actionError: null,
		actionErrorCode: undefined,
		exportNotice: null,
		verifiedExports,
		confirmedBackups: {},
		pendingInboxBytes: 0,
		hasVerifiedExport: (conv) => (conv ? matchesVerifiedCloudExport(verifiedExports[conv.id], conv) : false),
		hasConfirmedBackup: () => false,
		verifyLocalBackupFile: vi.fn(async (conv, file) => verifyLocalCloudBackupFile(file, conv)),
		selectConversation: vi.fn(),
		startNewDraft: vi.fn(),
		createAndSend: vi.fn(async () => detail),
		sendMessage: vi.fn(async () => {}),
		patchConversation: vi.fn(async () => detail),
		sendCommand: vi.fn(async () => {}),
		repairArchive: vi.fn(async () => {}),
		sealConversation: vi.fn(async () => {}),
		exportConversation: vi.fn(async () => ({
			ndjson: '{"type":"session"}\n',
			sealedEntryId: 4,
			count: 4,
			sha256: "abc123def456",
			incomplete: false,
		})),
		deleteConversation: vi.fn(async () => {}),
		loadEarlierMessages: vi.fn(async () => {}),
		refreshList: vi.fn(async () => {}),
		refreshModels: vi.fn(async () => {}),
		clearError: vi.fn(),
		clearExportNotice: vi.fn(),
		...overrides,
	};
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
			calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined, headers: new Headers(init?.headers) });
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
		expect(exp).toEqual({
			ndjson: '{"type":"session"}\n{"type":"message"}\n',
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
	it("shows Workspace nav link and opens Cloud Conversations directly when cloud_conversations is enabled without nodes", async () => {
		const fake = createFakeServer({ features: ["cloud_conversations"] });
		const wrappedFetch: typeof fetch = async (input, init) => {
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
		renderApp("/", wrappedFetch);
		const link = await screen.findByRole("link", { name: "Workspace" }, firstRender);
		expect(link.getAttribute("href")).toBe("/workspace");

		cleanup();
		renderApp("/workspace", wrappedFetch);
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
				nodes={[]}
				onSelect={vi.fn()}
				onNewConversation={vi.fn()}
				cloudEnabled
				cloudConversations={items}
				selectedCloudId="cc_run"
				onSelectCloud={onSelectCloud}
				onNewCloudConversation={onNewCloud}
				onToggleCloudPin={vi.fn()}
				onArchiveCloud={vi.fn()}
				onDeleteCloud={vi.fn()}
				onRepairCloudArchive={vi.fn()}
				onExportCloud={vi.fn()}
			/>,
		);

		expect(document.querySelector("[data-conversations-section='cloud']")).not.toBeNull();
		expect(document.querySelector("[data-conversation-no-nodes]")).toBeNull();
		expect(document.querySelector("[data-cloud-row-desync='cc_desync']")).not.toBeNull();
		expect(document.querySelector("[data-cloud-row-sealed='cc_sealed']")).not.toBeNull();

		fireEvent.click(document.querySelector("[data-cloud-conversation-row='cc_desync']")!);
		expect(onSelectCloud).toHaveBeenCalledWith("cc_desync");

		fireEvent.click(document.querySelector("[data-new-cloud-conversation]")!);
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
		expect(document.querySelector("[data-cloud-access-lock='private_memory']")).not.toBeNull();
		expect(document.querySelector<HTMLButtonElement>("[data-cloud-tool='web']")!.disabled).toBe(true);
		expect(document.querySelector<HTMLButtonElement>("[data-cloud-tool='mcp']")!.disabled).toBe(true);
		expect(document.querySelector<HTMLButtonElement>("[data-cloud-tool='memory']")!.disabled).toBe(false);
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
		expect(document.querySelector("[data-cloud-access-lock='external_tools']")).not.toBeNull();
		expect(document.querySelector<HTMLButtonElement>("[data-cloud-tool='memory']")!.disabled).toBe(true);
		expect(document.querySelector("[data-cloud-attach-image]")).toBeNull();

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
// 6. Cloud Settings UI (Origin-bound Cloud Magpie + Stage 4 Direct Providers + Remote MCP)

describe("Cloud Settings UI (Cloud Magpie, Direct Cloud Providers, Remote Cloud MCP)", () => {
	it("enforces zero-fallback copy, origin-bound key requirement, and Stage 4 provider/MCP CRUD", async () => {
		const calls: Array<{ method: string; url: string; body?: unknown }> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ method, url, body });

			if (url.includes("/settings/magpie-cloud")) {
				if (method === "PUT") {
					return jsonResponse(200, {
						vaultConfigured: true,
						configured: true,
						revision: 2,
						baseUrl: body.baseUrl,
						hasApiKey: true,
						keyHint: "…1234",
						updatedAt: 1_798_000_000_000,
					});
				}
				return jsonResponse(200, {
					vaultConfigured: true,
					configured: true,
					revision: 1,
					baseUrl: "https://magpie-a.example.com",
					hasApiKey: true,
					keyHint: "…9999",
					updatedAt: 1_798_000_000_000,
				});
			}
			if (url.includes("/settings/cloud-providers")) {
				if (method === "PUT") {
					return jsonResponse(200, {
						vaultConfigured: true,
						revision: 1,
						updatedAt: 1_798_000_000_000,
						providers: body.providers.map((p: Record<string, unknown>) => ({ ...p, hasApiKey: true, keyHint: "…abcd" })),
					});
				}
				return jsonResponse(200, { vaultConfigured: true, revision: 0, updatedAt: null, providers: [] });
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
					<CloudMagpieSettingsSection />
					<CloudProvidersSettingsSection />
					<CloudMcpSettingsSection />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		// Cloud Magpie loads and displays zero-fallback notice
		const urlInput = await screen.findByLabelText("Cloud Magpie Gateway URL");
		expect(screen.getAllByText(/Zero fallback to node Magpie/i).length).toBeGreaterThan(0);

		// Changing origin without a new API key shows inline validation error and skips PUT
		fireEvent.change(urlInput, { target: { value: "https://magpie-b.example.com" } });
		fireEvent.click(document.querySelector("[data-cloud-magpie-save]")!);
		expect(await screen.findByText(/API key is required/i)).toBeTruthy();
		expect(calls.filter((c) => c.method === "PUT" && c.url.includes("magpie-cloud"))).toHaveLength(0);

		// Providing new API key saves and invalidates /api/health
		fireEvent.change(screen.getByLabelText("Cloud Magpie API Key"), { target: { value: "sk-cloud-1234" } });
		fireEvent.click(document.querySelector("[data-cloud-magpie-save]")!);
		await waitFor(() =>
			expect(calls.some((c) => c.method === "PUT" && c.url.includes("magpie-cloud"))).toBe(true),
		);
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: HEALTH_KEY });

		// Stage 4 Direct Cloud Providers (preserving URL paths like /v1 + selecting API protocol)
		fireEvent.click(document.querySelector("[data-cloud-providers-toggle]")!);
		const addBtn = await waitFor(() => {
			const el = document.querySelector("[data-cloud-provider-add]");
			if (!el) throw new Error("missing add provider button");
			return el;
		});
		fireEvent.click(addBtn);
		fireEvent.change(document.querySelector("[data-cloud-provider-id='0']")!, { target: { value: "openrouter" } });
		fireEvent.change(document.querySelector("[data-cloud-provider-url='0']")!, { target: { value: "https://openrouter.ai/api/v1" } });
		fireEvent.change(document.querySelector("[data-cloud-provider-key='0']")!, { target: { value: "sk-or-1" } });
		// Select anthropic-messages via API Protocol picker
		const apiTrigger = document.querySelector("[data-cloud-provider-api='0']")!;
		fireEvent.click(apiTrigger);
		const anthropicOpt = await screen.findByRole("option", { name: "Anthropic Messages" });
		fireEvent.pointerDown(anthropicOpt);
		fireEvent.click(anthropicOpt);
		await waitFor(() => expect(apiTrigger.textContent).toContain("Anthropic Messages"));
		fireEvent.click(document.querySelector("[data-cloud-providers-save]")!);
		await waitFor(() =>
			expect(calls.some((c) => c.method === "PUT" && c.url.includes("cloud-providers"))).toBe(true),
		);
		const providerPut = calls.find((c) => c.method === "PUT" && c.url.includes("cloud-providers"));
		const providerBody = providerPut?.body as { providers?: Array<{ baseUrl: string; api: string }> } | undefined;
		expect(providerBody?.providers?.[0]).toMatchObject({
			baseUrl: "https://openrouter.ai/api/v1",
			api: "anthropic-messages",
		});

		// Stage 4 Remote Cloud MCP Servers (preserving query strings)
		fireEvent.click(document.querySelector("[data-cloud-mcp-toggle]")!);
		fireEvent.click(await waitFor(() => document.querySelector("[data-cloud-mcp-add]")!));
		fireEvent.change(document.querySelector("[data-cloud-mcp-id='0']")!, { target: { value: "linear" } });
		fireEvent.change(document.querySelector("[data-cloud-mcp-url='0']")!, { target: { value: "https://mcp.linear.app/sse?profile=readonly" } });
		fireEvent.click(document.querySelector("[data-cloud-mcp-save]")!);
		await waitFor(() =>
			expect(calls.some((c) => c.method === "PUT" && c.url.includes("cloud-mcp"))).toBe(true),
		);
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
							model: [{ role: "assistant", content: [{ type: "thinking", thinking: "Plan" }, { type: "text", text: "Raw reply" }] }],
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
			'event: idle_close\ndata: {}\n\n',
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
		await waitFor(() => expect(latestCtrl.verifiedExports["cc_sealed_p0"]).toEqual({
			verified: true,
			sealedEntryId: 2,
			sealedSha256: validSha,
			count: 2,
		}));
		expect(document.querySelector("[data-cloud-export-notice]")?.getAttribute("data-cloud-export-verified")).toBe("true");
		expect(document.querySelector<HTMLButtonElement>("[data-cloud-readonly-delete]")!.disabled).toBe(false);

		// Even with a verified receipt for (2, validSha), passing a mismatched manifest is rejected
		await expect(
			latestCtrl.deleteConversation({ ...sealedConv, sealedSha256: wrongSha }),
		).rejects.toThrow(/verify/i);
		expect(deleteUrls).toHaveLength(0);

		// Deleting with matching manifest via UI ConfirmDialog requires explicit backup-saved confirmation (Astra P2-01)
		// before enabling Delete conversation, then sends the verified receipt's exact (sealedEntryId, sealedSha256)
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-cloud-readonly-delete]")!);
		const confirmBtn = await screen.findByRole("button", { name: "Delete conversation" });
		expect((confirmBtn as HTMLButtonElement).disabled).toBe(true);
		const confirmCheckbox = document.querySelector("[data-cloud-confirm-backup-saved]")!;
		fireEvent.click(confirmCheckbox);
		await waitFor(() => expect((confirmBtn as HTMLButtonElement).disabled).toBe(false));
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
				return new Response('event: snapshot\ndata: {"entries":[],"items":[],"snapshotTruncated":false}\n\nevent: idle_close\ndata: {}\n\n', {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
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
		const archivedItems = [
			makeConversation({ id: "cc_arch_1", name: "Archived Postmortem", archived: true, updatedAt: 1_800_000 }),
		];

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
					nodes={[]}
					onSelect={vi.fn()}
					onNewConversation={vi.fn()}
					cloudEnabled={ctrl.enabled}
					cloudDrainMode={ctrl.drainMode}
					cloudAcceptNew={ctrl.acceptNew}
					cloudConversations={ctrl.conversations}
					cloudShowArchived={ctrl.showArchived}
					onToggleCloudArchived={ctrl.setShowArchived}
					cloudHasMore={ctrl.hasMoreConversations}
					cloudLoadingMore={ctrl.loadingMoreConversations}
					onLoadMoreCloud={() => void ctrl.loadMoreConversations()}
					hasVerifiedCloudExport={ctrl.hasVerifiedExport}
					onSelectCloud={ctrl.selectConversation}
					onNewCloudConversation={ctrl.startNewDraft}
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
			'event: idle_close\ndata: {}\n\n',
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
						models: [
							...normalizedModels.models,
							{ id: "gpt-4o", name: "GPT-4o", provider: "openrouter", api: "openai-completions" },
						],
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
				nodes={[]}
				onSelect={vi.fn()}
				onNewConversation={vi.fn()}
				cloudEnabled
				cloudConversations={[activeConv]}
				selectedCloudId={activeConv.id}
				onSelectCloud={vi.fn()}
				onNewCloudConversation={vi.fn()}
				onDeleteCloud={onDeleteCloud}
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
		await waitFor(() =>
			expect(document.querySelector("[data-cloud-model-trigger]")?.textContent).toMatch(/GPT-6\.2 Astra/i),
		);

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
			'event: idle_close\ndata: {}\n\n',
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

	it("Astra P2-01: separates verified export checksum from explicit backup-saved confirmation and supports local file SHA-256 re-check", async () => {
		const validNdjson = '{"type":"pi_entry","entry":{"id":1}}\n{"type":"pi_entry","entry":{"id":2}}\n';
		const validSha = await computeCloudExportSha256(validNdjson);
		const sealedConv = makeConversation({
			id: "cc_p2_backup",
			name: "Backup Verified Thread",
			lifecycleState: "sealed",
			sealedEntryId: 2,
			sealedEntryCount: 2,
			sealedInboxCount: 0,
			sealedSha256: validSha,
		});
		const deleteUrls: string[] = [];

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (init?.method === "DELETE" && url.includes("/cloud/conversations/cc_p2_backup")) {
				deleteUrls.push(url);
				return jsonResponse(200, { ok: true });
			}
			if (url.includes("/export")) {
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
			if (url.includes("/messages")) return jsonResponse(200, { items: [], hasMoreBefore: false, hasMoreAfter: false });
			if (url.includes("/cloud/conversations/cc_p2_backup")) return jsonResponse(200, sealedConv);
			if (url.includes("/cloud/conversations")) return jsonResponse(200, { items: [sealedConv], nextCursor: null });
			if (url.includes("/cloud/models")) return jsonResponse(200, { providers: [] });
			return jsonResponse(200, {});
		};

		const caps = new Set<CloudCapability>(["messages", "sse", "drain"]);
		const cloudMode: CloudMode = { enabled: true, acceptNew: false, drainMode: true, pauseExec: false };
		let latestCtrl!: CloudConversationsController;

		function BackupConfirmHarness() {
			const ctrl = useCloudConversations({
				enabled: true,
				capabilities: caps,
				cloudMode,
				client: null,
				socketStatus: "open",
				routeConversationId: "cc_p2_backup",
			});
			latestCtrl = ctrl;
			return <CloudConversationCanvas ctrl={ctrl} />;
		}

		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", mockFetch)}>
				<QueryClientProvider client={qc}>
					<BackupConfirmHarness />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		await waitFor(() => expect(latestCtrl.activeDetail?.id).toBe("cc_p2_backup"));

		// Export succeeds & verifies checksum, but backup-saved is NOT yet confirmed!
		await act(async () => {
			await latestCtrl.exportConversation("cc_p2_backup");
		});
		expect(latestCtrl.hasVerifiedExport(sealedConv)).toBe(true);
		expect(latestCtrl.hasConfirmedBackup(sealedConv)).toBe(false);

		// Calling deleteConversation directly without backupSavedConfirmed MUST fail!
		await act(async () => {
			await expect(latestCtrl.deleteConversation(sealedConv)).rejects.toThrow(/saved/i);
		});
		expect(latestCtrl.actionErrorCode).toBe("backup_save_confirmation_required");
		expect(deleteUrls).toHaveLength(0);

		// Open ConfirmDialog -> Delete conversation button MUST be disabled initially.
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-cloud-readonly-delete]")!);
		const confirmBtn = (await screen.findByRole("button", { name: "Delete conversation" })) as HTMLButtonElement;
		expect(confirmBtn.disabled).toBe(true);

		// Upload a tampered local file -> SHA-256 mismatch error shown, Delete remains disabled!
		const fileInput = document.querySelector<HTMLInputElement>("[data-cloud-verify-backup-file]")!;
		const badFile = new File(['{"corrupted":true}\n'], "wrong.ndjson", { type: "application/x-ndjson" });
		fireEvent.change(fileInput, { target: { files: [badFile] } });
		await waitFor(() =>
			expect(document.querySelector("[data-cloud-backup-file-status='mismatch']")).not.toBeNull(),
		);
		expect(confirmBtn.disabled).toBe(true);

		// Upload the authentic saved local file -> SHA-256 matches sealedSha256, enables Delete conversation!
		const goodFile = new File([validNdjson], "cc_p2_backup.ndjson", { type: "application/x-ndjson" });
		fireEvent.change(fileInput, { target: { files: [goodFile] } });
		await waitFor(() =>
			expect(document.querySelector("[data-cloud-backup-file-status='verified']")).not.toBeNull(),
		);
		expect(latestCtrl.hasConfirmedBackup(sealedConv)).toBe(true);
		await waitFor(() => expect(confirmBtn.disabled).toBe(false));

		// Confirm delete -> sends exact sealed manifest query params.
		fireEvent.click(confirmBtn);
		await waitFor(() => expect(deleteUrls).toHaveLength(1));
		expect(deleteUrls[0]).toContain("expectedSealedEntryId=2");
		expect(deleteUrls[0]).toContain(`expectedSealedSha256=${validSha}`);
	});

	it("Opus P2-10 + Astra P2-05: uses availableInputContextWindow(contextWindow, maxTokens) to warn accurately before sending", () => {
		// Exact unified formula: Math.max(0, contextWindow - maxTokens - 4096)
		expect(availableInputContextWindow(200_000, 50_000)).toBe(145_904);
		expect(availableInputContextWindow(32_000, 8_000)).toBe(19_904);
		expect(availableInputContextWindow(4_000, 2_000)).toBe(0);

		// 1) A single 512 KiB base64 image (~174,787 estimated tokens) fits 1.5 MiB wire cap
		//    but EXCEEDS a 200k-context / 50k-output model's 145,904 available input window!
		const maxBase64Img = {
			type: "image" as const,
			mimeType: "image/png" as const,
			data: "A".repeat(CLOUD_MAX_IMAGE_BASE64_BYTES),
		};
		const imgBudget = estimateCloudSendBudget({
			message: "Describe this image",
			images: [maxBase64Img],
			queued: false,
			contextWindow: 200_000,
			maxTokens: 50_000,
		});
		expect(imgBudget.wireLimitExceeded).toBe(false);
		expect(imgBudget.availableInputTokens).toBe(145_904);
		expect(imgBudget.contextWindowExceeded).toBe(true);
		expect(imgBudget.severity).toBe("warning");
		expect(imgBudget.warning).toMatch(/146k available input window/i);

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

		expect(
			sanitizeCloudModelMetaHints({ contextWindow: 32_768, maxTokens: 4_096, api: "anthropic-messages" }),
		).toEqual({
			contextWindow: 32_768,
			maxTokens: 4_096,
			api: "anthropic-messages",
		});
		expect(
			sanitizeCloudModelMetaHints({ contextWindow: 1_000, maxTokens: 4_096, api: "unknown-api" }),
		).toEqual({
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

		await waitFor(() =>
			expect(document.querySelector("[data-cloud-model-trigger]")?.textContent).toMatch(/Mini 32K/i),
		);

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

		// 3) Direct Cloud Providers settings form validates and persists optional contextWindow & maxTokens
		cleanup();
		const providerPuts: Array<Record<string, unknown>> = [];
		const settingsFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			if (url.includes("/settings/cloud-providers") && method === "PUT" && body) {
				providerPuts.push(body);
				return jsonResponse(200, {
					vaultConfigured: true,
					revision: 1,
					updatedAt: 1_798_000_000_000,
					providers: (body.providers as Array<Record<string, unknown>>).map((p) => ({
						...p,
						hasApiKey: true,
						keyHint: "…1234",
					})),
				});
			}
			return jsonResponse(200, { vaultConfigured: true, revision: 0, updatedAt: null, providers: [] });
		};

		const settingsQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<ApiContext.Provider value={new PikaApi("/", settingsFetch)}>
				<QueryClientProvider client={settingsQc}>
					<CloudProvidersSettingsSection />
				</QueryClientProvider>
			</ApiContext.Provider>,
		);
		fireEvent.click(document.querySelector("[data-cloud-providers-toggle]")!);
		const addBtn = await waitFor(() => {
			const el = document.querySelector("[data-cloud-provider-add]");
			if (!el) throw new Error("missing add provider button");
			return el;
		});
		fireEvent.click(addBtn);
		fireEvent.change(document.querySelector("[data-cloud-provider-id='0']")!, { target: { value: "local-vllm" } });
		fireEvent.change(document.querySelector("[data-cloud-provider-url='0']")!, {
			target: { value: "https://llm.example.com/v1" },
		});
		fireEvent.change(document.querySelector("[data-cloud-provider-key='0']")!, { target: { value: "sk-vllm-1" } });

		// Invalid maxTokens >= contextWindow is rejected inline before PUT
		fireEvent.change(document.querySelector("[data-cloud-provider-context-window='0']")!, { target: { value: "8192" } });
		fireEvent.change(document.querySelector("[data-cloud-provider-max-tokens='0']")!, { target: { value: "8192" } });
		fireEvent.click(document.querySelector("[data-cloud-providers-save]")!);
		expect(await screen.findByText(/smaller than context window/i)).toBeTruthy();
		expect(providerPuts).toHaveLength(0);

		// Valid optional contextWindow & maxTokens are saved in PUT /settings/cloud-providers
		fireEvent.change(document.querySelector("[data-cloud-provider-context-window='0']")!, {
			target: { value: "32768" },
		});
		fireEvent.change(document.querySelector("[data-cloud-provider-max-tokens='0']")!, { target: { value: "4096" } });
		fireEvent.click(document.querySelector("[data-cloud-providers-save]")!);
		await waitFor(() => expect(providerPuts).toHaveLength(1));
		expect((providerPuts[0]?.providers as Array<Record<string, unknown>>)?.[0]).toMatchObject({
			id: "local-vllm",
			contextWindow: 32_768,
			maxTokens: 4_096,
		});
	});
});
