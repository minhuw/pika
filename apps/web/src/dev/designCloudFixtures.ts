import type { CloudConversationsController } from "../cloud/useCloudConversations";
import type { CloudConversationDetail, CloudMessageEntry } from "../lib/cloud";
import type { CloudCapability } from "../lib/types";
import type { HarnessModelProvider } from "../nodes/workspace/modelPreferences";

const NOW = 1_798_000_000_000;

export const DESIGN_CLOUD_PROVIDERS: readonly HarnessModelProvider[] = [
	{
		providerId: "magpie",
		name: "Cloud Magpie",
		configured: true,
		models: [
			{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, contextWindow: 1_000_000, cost: { input: 3, output: 15, cacheRead: 0.3 } },
			{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000, cost: { input: 2.5, output: 10, cacheRead: 0.25 } },
			{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, contextWindow: 1_000_000, cost: { input: 1.25, output: 5, cacheRead: 0.12 } },
		],
	},
];

export const DESIGN_CLOUD_CONVERSATIONS: readonly CloudConversationDetail[] = [
	{
		id: "cc_design_01",
		lifecycleState: "active",
		dataAccessMode: "private_memory",
		name: "Q1 Release Rollout & Compatibility Checklist",
		nameSource: "owner",
		provider: "magpie",
		model: "claude-sonnet-5-5",
		thinking: "high",
		serviceTier: "fast",
		language: null,
		tools: { memory: true, web: false, mcp: false, browser: false },
		sessionId: "sess-cloud-design-01",
		pinned: true,
		archived: false,
		status: "idle",
		lastError: null,
		archiveState: "ok",
		createdAt: NOW - 3_600_000,
		updatedAt: NOW - 120_000,
		lastTurnAt: NOW - 120_000,
	},
	{
		id: "cc_design_02",
		lifecycleState: "active",
		dataAccessMode: "external_tools",
		name: "Cloudflare Workers DO SQLite Limits Investigation",
		nameSource: "auto",
		provider: "magpie",
		model: "gpt-6.2-astra",
		thinking: "medium",
		serviceTier: "standard",
		language: null,
		tools: { memory: false, web: true, mcp: true, browser: false },
		sessionId: "sess-cloud-design-02",
		pinned: false,
		archived: false,
		status: "running",
		lastError: null,
		archiveState: "ok",
		createdAt: NOW - 7_200_000,
		updatedAt: NOW - 30_000,
		lastTurnAt: NOW - 30_000,
	},
	{
		id: "cc_design_03",
		lifecycleState: "active",
		dataAccessMode: "unrestricted",
		name: "Ingest Replay & Archive Mirror Recovery Notes",
		nameSource: "owner",
		provider: "magpie",
		model: "gemini-4-neon",
		thinking: "low",
		serviceTier: "flex",
		language: null,
		tools: { memory: true, web: false, mcp: false, browser: false },
		sessionId: "sess-cloud-design-03",
		pinned: false,
		archived: false,
		status: "paused",
		lastError: null,
		archiveState: "desynced",
		createdAt: NOW - 21_600_000,
		updatedAt: NOW - 900_000,
		lastTurnAt: NOW - 900_000,
	},
	{
		id: "cc_design_04",
		lifecycleState: "sealed",
		sealedEntryId: 42,
		sealedEntryCount: 42,
		sealedInboxCount: 0,
		sealedSha256: "e3b0c44298fc1c149afbf4c8996fb924",
		dataAccessMode: "private_memory",
		name: "Sealed Incident Postmortem Archive (Exported)",
		nameSource: "owner",
		provider: "magpie",
		model: "claude-sonnet-5-5",
		thinking: "medium",
		serviceTier: "standard",
		language: null,
		tools: { memory: true, web: false, mcp: false, browser: false },
		sessionId: "sess-cloud-design-04",
		pinned: false,
		archived: false,
		status: "idle",
		lastError: null,
		archiveState: "ok",
		createdAt: NOW - 86_400_000,
		updatedAt: NOW - 43_200_000,
		lastTurnAt: NOW - 43_200_000,
	},
];

export const DESIGN_CLOUD_MESSAGES_BY_ID: Readonly<Record<string, readonly CloudMessageEntry[]>> = {
	cc_design_01: [
		{
			id: 1,
			type: "message",
			message: {
				role: "user",
				content:
					"Summarize the backward-compatibility rollout sequence for Cloud Conversations and flag anything Desktop clients need before Stage 3.",
			},
		},
		{
			id: 2,
			type: "message",
			message: {
				role: "assistant",
				content: [
					{
						type: "thinking",
						thinking:
							"Checking memory notes on RFC-010 rollout stages, Desktop CORS header allowlists, and CloudBrowser WS presence frames.",
					},
					{
						type: "toolCall",
						name: "memory_read",
						arguments: { query: "RFC-010 rollout desktop CORS" },
					},
					{
						type: "text",
						text: [
							"Here is the zero-downtime rollout order across Edge, `pika-conv`, Web, and Desktop:",
							"",
							"| Stage | Surface | Compatibility invariant |",
							"| --- | --- | --- |",
							"| **Stage 1** | `pika-core` + `pika-backend` | Additive schema & `CLOUD_NODE_ID = \"__cloud__\"` isolation |",
							"| **Stage 2** | `workers/pika-conv` + `pika-edge` | Origin-bound `vault:magpie_cloud`, zero fallback to node Magpie |",
							"| **Stage 3** | `apps/web` + `apps/desktop` | `cloudCapabilities` negotiation, `WsKind::CloudBrowser`, CORS headers |",
							"",
							"### Required Desktop CORS updates",
							"- Allow `Idempotency-Key` in `Access-Control-Allow-Headers` for safe create retries.",
							"- Expose `X-Pika-Export-Sealed-Entry-Id`, `X-Pika-Export-Count`, `X-Pika-Export-Sha256`, and `X-Pika-Export-Incomplete` so sealed NDJSON exports can verify checksums.",
						].join("\n"),
					},
				],
			},
		},
		{
			id: 3,
			type: "message",
			message: {
				role: "user",
				content: "Looks great. Confirm whether Web or MCP can be toggled back on in this thread.",
			},
		},
		{
			id: 4,
			type: "message",
			message: {
				role: "assistant",
				content: [
					{
						type: "text",
						text: "Because `memory_read` already ran in this conversation, `dataAccessMode` is irreversibly latched to **`private_memory`**. Both **Web** and **MCP** stay locked out for the lifetime of this thread to prevent cross-boundary exfiltration of private memory notes.",
					},
				],
			},
		},
	],
	cc_design_02: [
		{
			id: 1,
			type: "message",
			message: {
				role: "user",
				content: "Check the latest Cloudflare Durable Objects SQLite per-DO storage ceiling and alarm retry behavior.",
			},
		},
	],
	cc_design_03: [
		{
			id: 1,
			type: "message",
			message: {
				role: "user",
				content: "Draft the operator note for running archive-repair when the R2 mirror reports a gap.",
			},
		},
		{
			id: 2,
			type: "message",
			message: {
				role: "assistant",
				content: [
					{
						type: "text",
						text: "Archive repair withdraws the drifted mirror stream non-cascadingly, advances `archiveEpoch`, and replays entries cleanly into a fresh session mirror without touching the live conversation.",
					},
				],
			},
		},
	],
	cc_design_04: [
		{
			id: 1,
			type: "message",
			message: { role: "user", content: "Finalize the decommissioning export verification checklist." },
		},
		{
			id: 2,
			type: "message",
			message: {
				role: "assistant",
				content: [
					{
						type: "text",
						text: "Conversation sealed with `42` entries and `0` pending inbox items. Export the NDJSON stream and verify `X-Pika-Export-Sha256` before deletion.",
					},
				],
			},
		},
	],
};

export function createDesignCloudController(
	conversations: readonly CloudConversationDetail[],
	selectedId: string | undefined,
	draftMode: boolean,
	handlers: {
		onSelect: (id: string) => void;
		onNewDraft: () => void;
		onPatch: (id: string, patch: Partial<CloudConversationDetail>) => void;
	},
): CloudConversationsController {
	const active = selectedId ? conversations.find((c) => c.id === selectedId) : undefined;
	const messages = selectedId ? (DESIGN_CLOUD_MESSAGES_BY_ID[selectedId] ?? []) : [];
	return {
		enabled: true,
		capabilities: new Set<CloudCapability>(["messages", "sse", "memory", "web", "images", "drain"]),
		cloudMode: { enabled: true, acceptNew: true, drainMode: false, pauseExec: false },
		drainMode: false,
		pauseExec: false,
		acceptNew: true,
		canSeal: false,
		conversations,
		showArchived: false,
		setShowArchived: () => {},
		hasMoreConversations: false,
		loadingMoreConversations: false,
		loadMoreConversations: async () => {},
		loadingList: false,
		listError: null,
		models: {
			providers: [...DESIGN_CLOUD_PROVIDERS],
			models: DESIGN_CLOUD_PROVIDERS[0]!.models.map((m) => ({ ...m, provider: "magpie" })),
		},
		loadingModels: false,
		selectedId,
		draftMode,
		activeSummary: active,
		activeDetail: active,
		messages,
		hasMoreBefore: false,
		loadingDetail: false,
		loadingMore: false,
		streaming:
			active?.status === "running"
				? {
						text: "Reviewing Cloudflare DO SQLite storage quotas (`10 GB` max per DO, `805 MiB` configured soft cap) and `alarm()` automatic retry backoff…",
						thinking: "Checking latest workerd runtime constraints and queue redelivery behavior.",
						activeTools: [{ id: "tool_web_1", name: "web_search", status: "running" }],
					}
				: { text: "", thinking: "", activeTools: [] },
		transportMode: "sse",
		sending: false,
		compacting: false,
		repairing: false,
		sealing: false,
		exporting: false,
		actionError: null,
		actionErrorCode: undefined,
		exportNotice: null,
		verifiedExports: {},
		confirmedBackups: {},
		pendingInboxBytes: 0,
		hasVerifiedExport: () => false,
		hasConfirmedBackup: () => false,
		verifyLocalBackupFile: async () => ({ verified: false, reason: "Design fixture" }),
		selectConversation: handlers.onSelect,
		startNewDraft: handlers.onNewDraft,
		createAndSend: async () => active ?? conversations[0]!,
		sendMessage: async () => {},
		patchConversation: async (id, patch) => {
			handlers.onPatch(id, patch as Partial<CloudConversationDetail>);
			return { ...(active ?? conversations[0]!), ...(patch as Partial<CloudConversationDetail>) };
		},
		sendCommand: async () => {},
		repairArchive: async (id) => handlers.onPatch(id, { archiveState: "ok" }),
		sealConversation: async (id) => handlers.onPatch(id, { lifecycleState: "sealed", status: "idle" }),
		exportConversation: async () => ({ ndjson: "", sealedEntryId: 42, count: 42, sha256: "e3b0c44298fc", incomplete: false }),
		deleteConversation: async () => {},
		loadEarlierMessages: async () => {},
		retryLoadActive: () => {},
		refreshList: async () => {},
		refreshModels: async () => {},
		clearError: () => {},
		clearExportNotice: () => {},
	};
}
