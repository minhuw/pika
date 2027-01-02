import { createMemoryDevice, Outbox } from "@pika/outbox";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { CloudConversationCanvas } from "../cloud/CloudConversationCanvas";
import { type DocumentPlaces, DocumentPlacesContext } from "../components/DocumentEmbed";
import { Button, cn, Pressable } from "../components/ui";
import {
	ApiContext,
	ApiError,
	type BotItemDetail,
	type BotWebhookSecretResponse,
	type CreateBotAutomationRequest,
	type CreateBotItemRequest,
	type CreateBotRequest,
	type CreateBotWebhookRequest,
	type LogicalProject,
	PikaApi,
	type UpdateBotAutomationRequest,
	type UpdateBotItemRequest,
	type UpdateBotRequest,
	type UpdateBotWebhookRequest,
} from "../lib/api";
import { CloudApiClient } from "../lib/cloud";
import { serverAddress } from "../lib/documentRefs";
import { applyThemePreference, type Theme } from "../lib/theme";
import { ActivityRail, needYou } from "../nodes/chrome/ActivityRail";
import { WorkspaceTopStrip } from "../nodes/chrome/Chrome";
import { type ClientSettingsSection, ClientSettingsView } from "../nodes/chrome/ClientSettingsView";
import { FleetCanvas } from "../nodes/chrome/FleetView";
import type { AgentThreadState, NodeView } from "../nodes/client";
import type {
	AgentCommand,
	AgentInfo,
	AgentStopTaskResult,
	AgentThinkingLevel,
	AttentionResolveAction,
	BotAutomation,
	BotRecord,
	BotRunRecord,
	BotRunTriggerKind,
	BotWebhookDeliveryRecord,
	BotWebhookRecord,
	Checkout,
	OrchestrationStateSnapshot,
	PendingAgentUIRequest,
	ServiceTier,
	SessionEntryRecord,
	StopTaskTarget,
} from "../nodes/contract";
import { MessageDrafts, MessageDraftsContext } from "../nodes/message-drafts";
import { isOpenAttentionItem, type LostAttentionItem } from "../nodes/useAttention";
import { AgentRail, type RailAgent, useInbox } from "../nodes/workspace/AgentRail";
import { AgentThreadView } from "../nodes/workspace/AgentThreadView";
import { MachineCanvas } from "../nodes/workspace/MachineCanvas";
import { type BotDetailData, BotsCanvas, BotsSidebar } from "../nodes/workspace/BotsView";
import { type BotAttentionFeed, type NeedResolvePayload, resolveHomeConversation, selectBotNeeds } from "../nodes/workspace/bots/botActivity";
import { ConversationsSidebar } from "../nodes/workspace/ConversationsView";
import type { FloatingHighlightsChangedFile } from "../nodes/workspace/FloatingHighlightsCard";
import { MODEL_CATALOG_STORAGE_KEY, SEED_MODEL_CATALOG } from "../nodes/workspace/hud/modelCatalogClient";
import type { AgentChatroomSummary, AgentTelemetrySnapshot } from "../nodes/workspace/hud/types";
import type { MajorMode, ShellDomain } from "../nodes/workspace/majorMode";
import type { HarnessModelProvider } from "../nodes/workspace/modelPreferences";
import { parseOrchestrationView } from "../nodes/workspace/orchestration";
import { placeKey, railNode } from "../nodes/workspace/places";
import { AgentStatusBadge } from "../nodes/workspace/status";
import { ThreadTabShell } from "../nodes/workspace/ThreadTabShell";
import { isClosedBotItemStatus, parseBotItemLink } from "../nodes/workspace/bots/botItems";
import type { BotItemsFeed } from "../pages/workspace/useBotItems";
import { WorkspaceFrame } from "../pages/workspace/WorkspaceCanvas";
import { AskUserPreview } from "./AskUserPreview";
import { DockedThreadPreview } from "./DockedThreadPreview";
import { buildDesignBotsFixture, summarizeBotItem } from "./designBotsFixtures";
import { createDesignCloudController, DESIGN_CLOUD_CONVERSATIONS } from "./designCloudFixtures";
import { buildManyAgents } from "./designSidebarFixtures";
import { RunTimelinePreview } from "./RunTimelinePreview";
import { StreamingPreview } from "./StreamingPreview";
import { WorklogVariantsPreview } from "./WorklogVariantsPreview";

type StudioPreset = "messy" | "empty" | "dense" | "worklog" | "streaming" | "ask" | "timeline" | "docked" | "draft";
type StudioState = "idle" | "model-unmatched" | "model-benchmark" | "telemetry" | "inspector";

const PRESETS: readonly { id: StudioPreset; label: string }[] = [
	{ id: "messy", label: "Messy (Carrel)" },
	{ id: "empty", label: "Empty" },
	{ id: "dense", label: "Dense (Live)" },
	{ id: "worklog", label: "Worklog (3)" },
	{ id: "streaming", label: "Streaming" },
	{ id: "ask", label: "Ask UI" },
	{ id: "timeline", label: "Run Timeline" },
	{ id: "docked", label: "Docked" },
	{ id: "draft", label: "New Agent draft" },
];

const STATES: readonly { id: StudioState; label: string }[] = [
	{ id: "idle", label: "Idle" },
	{ id: "model-unmatched", label: "Model (Unmatched)" },
	{ id: "model-benchmark", label: "Model (Benchmarks)" },
	{ id: "telemetry", label: "Telemetry" },
	{ id: "inspector", label: "Inspector" },
];

const STUDIO_DOMAINS: readonly { id: ShellDomain; label: string }[] = [
	{ id: "agents", label: "Agents" },
	{ id: "conversations", label: "Cloud" },
	{ id: "bots", label: "Bots" },
	{ id: "fleet", label: "Fleet" },
];

const BASE_TIME = 1_796_649_300_000;
const STUDIO_HOME = "/Users/minhuw";
const BOT_PROJECTS: readonly LogicalProject[] = [
	{
		id: "proj_pika",
		key: "pika",
		name: "pika",
		collapsed: false,
		published: false,
		repos: [],
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
	},
];
const noop = () => {};
const asyncNoop = async () => {};

// Synchronously seed the L2 model catalog cache so `useModelCatalog()` reads fresh local catalog data
// without issuing `/api/v1/model-catalog` proxy requests when running Vite dev without a backend.
try {
	globalThis.localStorage?.setItem(MODEL_CATALOG_STORAGE_KEY, JSON.stringify({ cachedAt: Date.now(), catalog: SEED_MODEL_CATALOG }));
} catch {
	// Ignore restricted storage environments.
}

function parseOption<T extends string>(raw: string | null, items: readonly { id: T }[], fallback: T): T {
	return items.find((item) => item.id === raw)?.id ?? fallback;
}

type ModelSpec = [
	id: string,
	name: string,
	reasoning: boolean,
	contextWindow: number,
	cost?: { input: number; output: number; cacheRead: number },
];

function makeProvider(providerId: string, name: string, models: readonly ModelSpec[]): HarnessModelProvider {
	return {
		providerId,
		name,
		configured: true,
		models: models.map(([id, modelName, reasoning, contextWindow, cost]) => ({
			id,
			name: modelName,
			reasoning,
			contextWindow,
			...(cost ? { cost } : {}),
		})),
	};
}

const CUSTOM_GATEWAY_PROVIDERS: readonly HarnessModelProvider[] = [
	makeProvider("gateway", "Custom Gateway", [
		["grok47-500k", "Grok 4.7 @ 500k", true, 500_000, { input: 2.0, output: 6.0, cacheRead: 0.5 }],
		["qwen3-coder-480b-a35b-instruct-fp8@cn-east", "Qwen3 Coder 480B @ 256k", true, 256_000, { input: 0.9, output: 3.6, cacheRead: 0.12 }],
		["kimi-k2.5-thinking-preview-20260901", "Kimi K2.5 Thinking (256k)", true, 256_000, { input: 1.2, output: 4.8, cacheRead: 0.15 }],
		["minimax-m3-highspeed-enterprise-v2", "MiniMax M3 Highspeed @ 1M", true, 1_000_000, { input: 0.4, output: 1.6, cacheRead: 0.04 }],
		["mistral-devstral-2509-local-vllm", "Devstral 2509 (128k)", false, 128_000],
	]),
	makeProvider("ollama", "Ollama Local", [
		["llama3.3-70b-instruct-q4_k_m", "Llama 3.3 70B Q4", false, 128_000],
		["deepseek-r1-distill-qwen-32b-mlx", "DeepSeek R1 Distill 32B", true, 128_000],
	]),
];

const FRONTIER_PROVIDERS: readonly HarnessModelProvider[] = [
	makeProvider("anthropic", "Anthropic", [
		["claude-fable-5-2", "Claude Fable 5.2", true, 1_000_000],
		["claude-opus-5-5", "Claude Opus 5.5", true, 1_000_000],
		["claude-sonnet-5-5", "Claude Sonnet 5.5", true, 1_000_000],
	]),
	makeProvider("openai", "OpenAI", [
		["gpt-6.2-astra", "GPT-6.2 Astra", true, 1_050_000],
		["gpt-6.2-sol", "GPT-6.2 Sol", true, 1_050_000],
	]),
	makeProvider("google", "Google", [["gemini-4-neon", "Gemini 4 Neon", true, 1_000_000]]),
	makeProvider("zai", "Z.ai", [["glm-5.4", "GLM-5.4", true, 1_000_000]]),
	makeProvider("deepseek", "DeepSeek", [["deepseek-flash", "DeepSeek V4.1 Flash", true, 1_000_000]]),
];

const toChangedFiles = (rows: readonly [string, number, number][]): FloatingHighlightsChangedFile[] =>
	rows.map(([path, insertions, deletions]) => ({ path, insertions, deletions }));

const CARREL_CHANGED_FILES: FloatingHighlightsChangedFile[] = [
	...toChangedFiles([
		["SKILL.md", 18, 4],
		["i18n.resources.json", 64, 12],
		["vscode-known-variables.json", 22, 8],
		["eslint.config.js", 9, 3],
		["product.json", 14, 6],
		["package.json", 5, 2],
		["src/vs/workbench/browser/layout.ts", 48, 21],
		["src/vs/workbench/browser/parts/titlebar/titlebarPart.ts", 31, 15],
		["src/vs/workbench/browser/parts/activitybar/activitybarPart.ts", 19, 9],
		["src/vs/workbench/browser/parts/sidebar/sidebarPart.ts", 12, 4],
	]),
	...Array.from({ length: 49 }, (_, i) => {
		const idx = i + 10;
		return {
			path: `src/vs/workbench/contrib/carrel/panel-${String(i + 1).padStart(2, "0")}.ts`,
			insertions: 4 + (idx % 7),
			deletions: 1 + (idx % 4),
		};
	}),
];

const DENSE_CHANGED_FILES = toChangedFiles([
	["apps/web/src/styles.css", 93, 24],
	["apps/web/src/nodes/chrome/Chrome.tsx", 38, 17],
	["apps/web/src/nodes/workspace/ComposerDock.tsx", 184, 210],
	["apps/web/src/nodes/workspace/FloatingHighlightsCard.tsx", 142, 288],
	["apps/web/src/nodes/workspace/ModelPickerPopover.tsx", 216, 175],
	["apps/web/src/nodes/workspace/hud/HudBezel.tsx", 248, 302],
	["apps/web/src/nodes/workspace/useStickyScroll.ts", 54, 22],
	["apps/web/src/nodes/workspace/ConversationsView.tsx", 12, 8],
	["tests/design-system-gate.test.ts", 137, 0],
]);

type EntrySeed = { offsetMs: number; message: Record<string, unknown> };
const textBlock = (text: string) => ({ type: "text", text });
const thinkingBlock = (thinking: string) => ({ type: "thinking", thinking });
const toolCallBlock = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name, arguments: args });
const userMsg = (offsetMs: number, text: string): EntrySeed => ({ offsetMs, message: { role: "user", content: [textBlock(text)] } });
const assistantMsg = (offsetMs: number, content: Record<string, unknown>[]): EntrySeed => ({
	offsetMs,
	message: { role: "assistant", content },
});
const toolResultMsg = (offsetMs: number, toolCallId: string, toolName: string, durationMs: number, text: string): EntrySeed => ({
	offsetMs,
	message: { role: "toolResult", toolCallId, toolName, durationMs, content: [textBlock(text)] },
});

function makeEntryChain(prefix: string, seeds: readonly EntrySeed[]): SessionEntryRecord[] {
	return seeds.map((seed, idx) => ({
		id: `${prefix}-${idx + 1}`,
		type: "message",
		parentId: idx === 0 ? null : `${prefix}-${idx}`,
		timestamp: new Date(BASE_TIME - seed.offsetMs).toISOString(),
		message: seed.message,
	}));
}

const MESSY_SUMMARY_TEXT = [
	"Carrel is a slim, AI-free desktop code editor forked from Microsoft Code - OSS. It keeps the editor, files, search, source control, terminal, and the extension platform, and deliberately drops the debugger, test-runner UI, and all built-in AI, chat, agent, and Copilot features.",
	"",
	"The workbench is being reshaped into its own calmer layout, branded and packaged as Carrel, with updates from Open VSX or a Carrel-controlled registry instead of the Microsoft Marketplace. It must stay independently implemented: no Cursor or Microsoft product names, logos, or credentials in releases.",
	"",
	"Development is a stacked Jujutsu history on top of an unmodified Code - OSS release:",
	"",
	"- **upstream-stable** is the unmodified fork point.",
	"- **carrel-project** holds repository policy.",
	"- **carrel-ai-removal** strips built-in AI.",
	"- **carrel-opinion** cuts the debugger and testing UI.",
	"- **carrel-layout** covers the workbench look and interaction.",
	"- **carrel** handles branding, packaging, signing, and releases.",
	"",
	"The version tracks upstream plus a Carrel suffix (for example `1.132.0+0.1.0`). Only `main` is pushed; stage bookmarks stay local. Releases are tag-triggered, and a full Electron unit suite has to pass before `main` moves or a tag is cut. The checkout's `package.json` currently reports upstream version `1.149.0`.",
	"",
	"### 测量结果",
	"",
	"| 版本 | 通常 | 最慢 | 停止后停顿 |",
	"| --- | --- | --- | --- |",
	"| 修复前 | 4635 ms | 6411 ms | 3963 ms |",
	"| 只修文档数据 | 172 ms | 355 ms | 113 ms |",
	"",
	"本地化状态：中文界面（简体 / 繁體）与 CJK 字体回退已同步至 `i18n.resources.json`，在 macOS 与 Linux 桌面端均保持清晰字重与行高。",
	"",
	"```ts",
	"const count = useStorePart(session.connection, (now) => now.unsavedUpdates);",
	"```",
].join("\n");

const MESSY_ENTRIES = makeEntryChain("m", [
	userMsg(180_000, "hello?"),
	assistantMsg(175_000, [textBlock("Hello. What do you want to work on in Carrel?")]),
	userMsg(120_000, "summarize this project?"),
	assistantMsg(117_000, [
		thinkingBlock(
			"Checking README.md and package.json directly so the project overview, Jujutsu branch stack, and upstream version match the checkout instead of relying on stale notes.",
		),
		textBlock("I'll pull the project description and current version so the summary matches the repo, not just the standing notes."),
	]),
	assistantMsg(114_000, [
		thinkingBlock("Reading README.md and package.json in parallel to confirm fork scope and upstream release number."),
		toolCallBlock("tc-readme", "read", { path: "README.md" }),
		toolCallBlock("tc-pkg", "read", { path: "package.json" }),
	]),
	toolResultMsg(113_991, "tc-readme", "read", 9, "# Carrel\nSlim, AI-free desktop code editor forked from Microsoft Code - OSS."),
	toolResultMsg(113_984, "tc-pkg", "read", 7, '{ "name": "code-oss-dev", "version": "1.149.0" }'),
	assistantMsg(108_000, [textBlock(MESSY_SUMMARY_TEXT)]),
]);

const DENSE_ENTRIES = makeEntryChain("d", [
	userMsg(240_000, "Audit the Graphite surface tokens, collapse the resting composer HUD, and verify zero double-border shadow rings."),
	assistantMsg(210_000, [
		thinkingBlock(
			"Scanning styles.css and workspace.css for shadow rings, then checking ComposerDock and FloatingHighlightsCard for redundant surfaces.",
		),
		toolCallBlock("d-tc-1", "grep", { pattern: "0 0 0 1px", path: "apps/web/src" }),
		toolCallBlock("d-tc-2", "read", { path: "apps/web/src/styles.css" }),
		toolCallBlock("d-tc-3", "edit", {
			path: "apps/web/src/styles.css",
			oldText: "--shadow-composer: 0 0 0 1px rgb(0 0 0 / 0.1);",
			newText: "--shadow-composer: 0 4px 16px -4px rgb(28 27 25 / 0.06);",
		}),
	]),
	toolResultMsg(209_940, "d-tc-1", "grep", 24, "0 matches remaining after token cleanup."),
	toolResultMsg(209_910, "d-tc-2", "read", 12, "Verified .surface-composer, .surface-popover, and .surface-inspector tokens."),
	toolResultMsg(209_880, "d-tc-3", "edit", 18, "Updated apps/web/src/styles.css (+1 -1)"),
	assistantMsg(180_000, [
		textBlock(
			"Separated shadow elevation from single-layer `1px` borders across `styles.css` and `workspace.css`, promoted `.surface-composer` / `.surface-popover` / `.surface-inspector`, and wired the ratchet gate in `tests/design-system-gate.test.ts`.",
		),
	]),
]);

const makeChatroom = (
	room: string,
	unread: number,
	peerCount: number,
	lastSender: string,
	lastPreview: string,
	offsetMs: number,
	isRep?: boolean,
): AgentChatroomSummary => ({
	room,
	unread,
	peerCount,
	lastSender,
	lastPreview,
	lastAt: BASE_TIME - offsetMs,
	...(isRep ? { isRep } : {}),
});

const MESSY_TELEMETRY: AgentTelemetrySnapshot = {
	tokensPerSec: 67,
	sparkline: [44, 52, 59, 63, 61, 70, 68, 67],
	ttftMs: 2990,
	contextBreakdown: {
		window: 500_000,
		systemPrompt: 3400,
		toolDefinitions: 4800,
		userMessages: 1100,
		assistantText: 1900,
		toolCalls: 800,
		toolResults: 6800,
		thinking: 1600,
	},
	usage: {
		input: 4200,
		output: 1420,
		thinking: 2180,
		cacheRead: 46200,
		cacheWrite: 1800,
		totalTokens: 55800,
		costUsd: 0.003,
		cacheSavedUsd: 0.041,
	},
	toolStats: {
		totalCalls: 2,
		errorCount: 0,
		totalDurationMs: 16,
		byTool: [{ name: "read", calls: 2, errors: 0, totalMs: 16 }],
		hotspots: [
			{ callId: "tc-readme", name: "read", summary: "README.md", durationMs: 9 },
			{ callId: "tc-pkg", name: "read", summary: "package.json", durationMs: 7 },
		],
	},
	turns: [
		{
			id: "t-1",
			turnIndex: 1,
			ttftMs: 620,
			thinkingMs: 180,
			outputMs: 320,
			toolMs: 0,
			tokensPerSec: 74,
			outputTokens: 18,
			toolCount: 0,
			costUsd: 0.0004,
			detail: "hello?",
		},
		{
			id: "t-2",
			turnIndex: 2,
			ttftMs: 2990,
			thinkingMs: 920,
			outputMs: 2140,
			toolMs: 16,
			tokensPerSec: 67,
			thinkingTokens: 320,
			outputTokens: 295,
			toolCount: 2,
			costUsd: 0.0026,
			detail: "summarize this project?",
		},
	],
	chatrooms: [makeChatroom("proj-carrel", 0, 1, "carrel-sync", "Upstream 1.149.0 rebase check ready", 420_000)],
};

const DENSE_TELEMETRY: AgentTelemetrySnapshot = {
	tokensPerSec: 184,
	sparkline: [120, 146, 162, 174, 169, 181, 188, 184],
	ttftMs: 720,
	contextBreakdown: {
		window: 1_000_000,
		systemPrompt: 6_200,
		toolDefinitions: 12_200,
		userMessages: 14_800,
		assistantText: 34_200,
		toolCalls: 18_600,
		toolResults: 227_600,
		thinking: 29_400,
	},
	usage: {
		input: 52_400,
		output: 19_200,
		thinking: 36_800,
		cacheRead: 418_000,
		cacheWrite: 24_000,
		totalTokens: 550_400,
		costUsd: 0.42,
		cacheSavedUsd: 3.26,
	},
	toolStats: {
		totalCalls: 9,
		errorCount: 0,
		totalDurationMs: 284,
		byTool: [
			{ name: "read", calls: 4, errors: 0, totalMs: 52 },
			{ name: "edit", calls: 3, errors: 0, totalMs: 88 },
			{ name: "grep", calls: 2, errors: 0, totalMs: 144 },
		],
		hotspots: [
			{ callId: "d-tc-1", name: "grep", summary: "0 0 0 1px in apps/web/src", durationMs: 92 },
			{ callId: "d-tc-3", name: "edit", summary: "apps/web/src/styles.css", durationMs: 41 },
		],
	},
	turns: [
		{
			id: "dt-1",
			turnIndex: 1,
			ttftMs: 720,
			thinkingMs: 1380,
			outputMs: 1940,
			toolMs: 54,
			tokensPerSec: 184,
			thinkingTokens: 1240,
			outputTokens: 610,
			toolCount: 3,
			costUsd: 0.42,
			detail: "Audit Graphite surface tokens",
		},
	],
	chatrooms: [
		makeChatroom("ws-graphite", 2, 3, "token-verifier", "All 8 core files pass design-system-gate", 90_000, true),
		makeChatroom("proj-pika", 0, 2, "visual-critic", "Checking narrow 1100px viewport spacing", 310_000),
	],
};

const DENSE_PENDING_APPROVAL: PendingAgentUIRequest = {
	id: "req-approve-build",
	method: "confirm",
	title: "Run production build & verify DCE?",
	message: "Execute `pnpm run build` to confirm zero dev-studio symbols leak into `apps/web/dist`.",
	createdAt: BASE_TIME - 15_000,
};

interface PresetScenario {
	nodeId: string;
	nodeName: string;
	home: string;
	title: string;
	placeLabel: string;
	placeDetail: string;
	checkout: Checkout;
	agent: AgentInfo;
	siblingAgents: AgentInfo[];
	thread: AgentThreadState;
	providers: readonly HarnessModelProvider[];
	telemetry?: AgentTelemetrySnapshot;
	changedFileItems?: readonly FloatingHighlightsChangedFile[];
	chatrooms?: readonly AgentChatroomSummary[];
	hasInspectorActivity: boolean;
}

function makeCheckout(name: string, branch: string, head: string, detached = false): Checkout {
	const path = `${STUDIO_HOME}/Code/${name}`;
	return {
		id: `chk-${name}`,
		project: name,
		name,
		path,
		kind: "git",
		repository: name,
		source: "configured",
		settings: {},
		worktrees: [{ path, branch, head, isMain: true, prunable: false, locked: false, detached }],
	};
}

function makeAgent(checkout: Checkout, slug: string, name: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: `ag-${slug}`,
		sessionId: `sess-${slug}`,
		rootSessionId: `sess-${slug}`,
		cwd: checkout.path,
		name,
		runState: "hibernated",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		createdAt: BASE_TIME - 600_000,
		updatedAt: BASE_TIME - 600_000,
		checkoutId: checkout.id,
		worktreePath: checkout.path,
		projectName: checkout.name,
		projectRoot: checkout.path,
		...overrides,
	};
}

function makeThread(agent: AgentInfo, overrides: Partial<AgentThreadState> = {}): AgentThreadState {
	return {
		agentId: agent.agentId,
		attached: true,
		generation: agent.generation,
		sessionId: agent.sessionId,
		leafId: agent.leafId,
		entries: [],
		hasMoreBefore: false,
		resync: false,
		runState: agent.runState,
		streamingMessages: [],
		bashExecutions: [],
		processes: [],
		loadedEntries: {},
		notices: [],
		...overrides,
	};
}

function makeScenario(
	checkout: Checkout,
	agent: AgentInfo,
	thread: AgentThreadState,
	extra: Omit<PresetScenario, "nodeId" | "nodeName" | "home" | "checkout" | "agent" | "thread" | "title" | "placeDetail">,
): PresetScenario {
	return {
		nodeId: "mac-studio",
		nodeName: "mac-studio",
		home: STUDIO_HOME,
		title: agent.name ?? checkout.name,
		placeDetail: checkout.name,
		checkout,
		agent,
		thread,
		...extra,
	};
}

function buildScenario(preset: StudioPreset): PresetScenario {
	if (preset === "empty") {
		const checkout = makeCheckout("pika", "main", "5b0ffe9");
		const agent = makeAgent(checkout, "empty-1", "pika", {
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			thinking: "medium",
			serviceTier: "standard",
		});
		return makeScenario(checkout, agent, makeThread(agent), {
			placeLabel: "main",
			siblingAgents: [],
			providers: FRONTIER_PROVIDERS,
			hasInspectorActivity: false,
		});
	}

	if (preset === "dense") {
		const checkout = makeCheckout("pika", "feat/graphite-v2", "8fe08da");
		const agent = makeAgent(checkout, "dense-1", "graphite-redesign", {
			runState: "waiting_approval",
			pinned: true,
			generation: 4,
			leafId: "d-6",
			pendingRequests: [DENSE_PENDING_APPROVAL],
			createdAt: BASE_TIME - 1_200_000,
			updatedAt: BASE_TIME - 5_000,
			provider: "anthropic",
			model: "claude-fable-5-2",
			thinking: "high",
			serviceTier: "fast",
			contextUsage: { tokens: 343_000, contextWindow: 1_000_000, percent: 34 },
			telemetry: DENSE_TELEMETRY as unknown as AgentInfo["telemetry"],
			sessionModes: ["swarm"],
			activeDescendants: 2,
		});
		const sibling = makeAgent(checkout, "dense-2", "visual-regression-audit", {
			runState: "idle",
			generation: 2,
			createdAt: BASE_TIME - 900_000,
			updatedAt: BASE_TIME - 120_000,
			provider: "openai",
			model: "gpt-6.2-astra",
			thinking: "medium",
		});
		const denseOrchSnapshot: OrchestrationStateSnapshot = {
			version: 1,
			sessionId: agent.sessionId,
			updatedAt: BASE_TIME - 12_000,
			swarmActive: true,
			board: {
				version: 1,
				sessionId: agent.sessionId,
				updatedAt: BASE_TIME - 18_000,
				cards: [
					{
						id: "c1",
						title: "Verify dark-theme shadow separation across popovers",
						status: "blocked",
						workerId: "w-auditor",
						agent: "design-auditor",
						note: "Merge conflict in styles.css after token cleanup; needs base decision before continuing",
						updatedAt: BASE_TIME - 18_000,
					},
					{
						id: "c2",
						title: "Align ComposerDock vertical rhythm and Swarm chip",
						status: "doing",
						workerId: "w-builder",
						agent: "ui-builder",
						note: "Checking narrow 1100px wrapping behavior",
						updatedAt: BASE_TIME - 45_000,
					},
					{
						id: "c3",
						title: "Run design-system-gate and visual Playwright audit",
						status: "todo",
						updatedAt: BASE_TIME - 90_000,
					},
					{
						id: "c4",
						title: "Remove legacy double-border shadow rings",
						status: "done",
						workerId: "w-verifier",
						agent: "token-verifier",
						updatedAt: BASE_TIME - 180_000,
					},
				],
			},
			workers: [
				{
					id: "w-auditor",
					kind: "swarm",
					role: "design-auditor",
					description: "Audit dark-theme popover shadow contrast & border separation",
					status: "blocked",
					model: "claude-sonnet-5-5",
					activeTool: "edit",
					cardId: "c1",
					output:
						"Checked `.surface-popover` and `.surface-inspector` across light and dark palettes.\n\nRebase onto `feat/graphite-v2` hit two overlapping hunks in `styles.css` and `workspace.css`. Ready to resolve once you steer which shadow curve to keep.",
					worktree: {
						path: `${STUDIO_HOME}/Code/pika/.worktrees/swarm-shadow-audit`,
						branch: "swarm/shadow-audit",
						baseHead: "8fe08da",
						status: "conflict",
						conflictFiles: ["apps/web/src/styles.css", "apps/web/src/nodes/chrome/workspace.css"],
						diffStat: "2 files changed, 18 insertions(+), 6 deletions(-)",
					},
					startedAt: BASE_TIME - 300_000,
					updatedAt: BASE_TIME - 18_000,
				},
				{
					id: "w-builder",
					kind: "swarm",
					role: "ui-builder",
					description: "Refine ComposerDock toolbar rhythm and ModeStatusPill chip",
					status: "running",
					model: "gpt-6.2-astra",
					activeTool: "read",
					cardId: "c2",
					output: "Inspecting `ModeStatusPill.tsx` flex wrapping at 1100px width — zero middle dots inside `[data-composer-frame]`.",
					worktree: {
						path: `${STUDIO_HOME}/Code/pika/.worktrees/swarm-composer-rhythm`,
						branch: "swarm/composer-rhythm",
						baseHead: "8fe08da",
						status: "active",
						diffStat: "1 file changed, 42 insertions(+), 14 deletions(-)",
					},
					startedAt: BASE_TIME - 240_000,
					updatedAt: BASE_TIME - 15_000,
				},
				{
					id: "w-verifier",
					kind: "swarm",
					role: "token-verifier",
					description: "Remove legacy 0 0 0 1px shadow rings",
					status: "done",
					model: "claude-sonnet-5-5",
					cardId: "c4",
					output: "All shadow tokens verified clean against `tests/design-system-gate.test.ts`.",
					worktree: {
						path: `${STUDIO_HOME}/Code/pika/.worktrees/swarm-shadow-clean`,
						branch: "swarm/shadow-clean",
						baseHead: "8fe08da",
						status: "merged",
						diffStat: "2 files changed, 12 insertions(+), 19 deletions(-)",
					},
					startedAt: BASE_TIME - 500_000,
					finishedAt: BASE_TIME - 180_000,
				},
				{
					id: "w-explore",
					kind: "agent",
					role: "explorer",
					description: "Trace keyboard focus traps across floating inspector",
					status: "running",
					model: "gemini-4-neon",
					activeTool: "grep",
					output: "Scanning `focus-visible` rings in `FloatingHighlightsCard.tsx` and `OrchestrationInspector.tsx`.",
					startedAt: BASE_TIME - 120_000,
					updatedAt: BASE_TIME - 12_000,
				},
				{
					id: "w-explore-child",
					parentId: "w-explore",
					kind: "agent",
					role: "a11y-checker",
					description: "Verify ARIA roles on collapsible sections",
					status: "running",
					model: "gemini-4-neon",
					activeTool: "read",
					output: "Checking `aria-expanded` and `role='region'` landmarks.",
					startedAt: BASE_TIME - 80_000,
					updatedAt: BASE_TIME - 10_000,
				},
			],
			herderRuns: [
				{
					runId: "run-graphite",
					title: "Graphite Flat Compact Polish",
					status: "running",
					running: true,
					launchActive: false,
					goal: "Unify the floating Inspector, interactive worker drawer, and Graphite surface tokens.",
					completedSteps: 2,
					totalSteps: 3,
					steps: [
						{
							stepId: "s1",
							label: "Surface tokens & shadows",
							role: "builder",
							status: "completed",
							running: false,
							worktreeBranch: "herder/s1-tokens",
						},
						{
							stepId: "s2",
							label: "Composer & adaptive picker",
							role: "builder",
							status: "completed",
							running: false,
							worktreeBranch: "herder/s2-composer",
						},
						{
							stepId: "s3",
							label: "Playwright visual verify",
							role: "verifier",
							status: "running",
							running: true,
							worktreeBranch: "herder/s3-verify",
							summary: "Capturing light & dark desktop views at 1280×800.",
						},
					],
				},
			],
			councils: [],
		};
		const thread = makeThread(agent, {
			entries: DENSE_ENTRIES,
			streamingMessages: [
				{
					messageId: "stream-live-1",
					contentIndex: 0,
					kind: "text_delta",
					thinking: "Cross-checking dark-mode contrast ratios on .surface-composer and .surface-popover before capturing screenshots.",
					text: "Verifying dark-theme ink contrast (`#f0efe9` on `#171715`) and responsive single-column popover clamping at `1100×760`…",
				},
			],
			orchestrationState: denseOrchSnapshot,
			processes: [{ id: "proc-1", name: "vite dev --port 5173", status: "running", pid: 48210 }],
		});
		return makeScenario(checkout, agent, thread, {
			placeLabel: "feat/graphite-v2",
			siblingAgents: [sibling],
			providers: FRONTIER_PROVIDERS,
			telemetry: DENSE_TELEMETRY as unknown as AgentInfo["telemetry"],
			changedFileItems: DENSE_CHANGED_FILES,
			chatrooms: DENSE_TELEMETRY.chatrooms,
			hasInspectorActivity: true,
		});
	}

	// Default: `messy` — faithfully reproduces the user's real Carrel scenario.
	const checkout = makeCheckout("carrel", "79c8869", "79c8869", true);
	const agent = makeAgent(checkout, "carrel-1", "carrel", {
		generation: 2,
		leafId: "m-8",
		updatedAt: BASE_TIME - 108_000,
		provider: "gateway",
		model: "grok47-500k",
		thinking: "high",
		serviceTier: "standard",
		contextUsage: { tokens: 20_400, contextWindow: 500_000, percent: 4 },
		telemetry: MESSY_TELEMETRY as unknown as AgentInfo["telemetry"],
	});
	const sibling = makeAgent(checkout, "carrel-2", "upstream-1.149-rebase", {
		createdAt: BASE_TIME - 3_600_000,
		updatedAt: BASE_TIME - 2_400_000,
		provider: "gateway",
		model: "qwen3-coder-480b-a35b-instruct-fp8@cn-east",
		thinking: "medium",
	});
	return makeScenario(checkout, agent, makeThread(agent, { entries: MESSY_ENTRIES }), {
		placeLabel: "79c8869",
		siblingAgents: [sibling],
		providers: CUSTOM_GATEWAY_PROVIDERS,
		telemetry: MESSY_TELEMETRY as unknown as AgentInfo["telemetry"],
		changedFileItems: CARREL_CHANGED_FILES,
		chatrooms: MESSY_TELEMETRY.chatrooms,
		hasInspectorActivity: false,
	});
}

function ControlGroup<T extends string>({
	label,
	items,
	value,
	attr,
	onChange,
}: {
	label: string;
	items: readonly { id: T; label: string }[];
	value: T;
	attr: "data-studio-preset" | "data-studio-state";
	onChange: (next: T) => void;
}) {
	return (
		<div className="flex items-center gap-0.5" role="group" aria-label={label}>
			{items.map((item) => (
				<Pressable
					key={item.id}
					type="button"
					onClick={() => onChange(item.id)}
					aria-pressed={value === item.id}
					{...{ [attr]: item.id }}
					className={cn(
						"h-6 items-center rounded-sm px-2 text-meta transition-colors",
						value === item.id ? "bg-hover font-medium text-ink" : "text-subtle hover:bg-hover hover:text-ink",
					)}
				>
					{item.label}
				</Pressable>
			))}
		</div>
	);
}

/**
 * Dev-only Live Design Studio (`/ __design`, strictly tree-shaken to 0 bytes in production builds).
 * Renders the REAL `ActivityRail`, `AgentRail`, `WorkspaceTopStrip`, `AgentThreadView`, `ComposerDock`,
 * `ModelPickerPopover`, `ContextTelemetryTrigger` (`HudBezel`), `WorklogGroup`, and `FloatingHighlightsCard`
 * using the real `styles.css` + `workspace.css` tokens with zero duplicate styling.
 */
export function DesignPlayground() {
	const initialParams = useMemo(() => {
		const params = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
		return {
			preset: parseOption(params.get("preset"), PRESETS, "messy"),
			theme: (params.get("theme") === "dark" ? "dark" : "light") as Theme,
			state: parseOption(params.get("state"), STATES, "idle"),
			domain: parseOption(params.get("domain"), STUDIO_DOMAINS, "agents"),
			botId: params.get("bot") ?? undefined,
			itemsState: params.get("itemsState") ?? undefined,
			questionState: params.get("questionState") ?? undefined,
			showControls: params.get("controls") !== "0",
			manyAgents: params.get("rail") === "many",
			darwinDesktop: params.get("darwin") === "1",
		};
	}, []);

	const [preset, setPreset] = useState<StudioPreset>(initialParams.preset);
	const [theme, setTheme] = useState<Theme>(initialParams.theme);
	const [studioState, setStudioState] = useState<StudioState>(initialParams.state);
	const [domain, setDomain] = useState<ShellDomain>(initialParams.domain);
	const initialBotsFixture = useMemo(() => buildDesignBotsFixture(STUDIO_HOME), []);
	const [botDetails, setBotDetails] = useState<Record<string, BotDetailData>>(() => initialBotsFixture.details);
	const [selectedBotId, setSelectedBotId] = useState<string | undefined>(() =>
		initialParams.botId && initialBotsFixture.details[initialParams.botId]
			? initialParams.botId
			: Object.keys(initialBotsFixture.details)[0],
	);
	/** By Bot: the open conversation, or `new` for a new draft. A Bot without an entry shows its home chat. */
	const [botChats, setBotChats] = useState<Readonly<Record<string, { convId?: string }>>>({});
	const [botSwitcherOpen, setBotSwitcherOpen] = useState(false);
	const [botBoardFor, setBotBoardFor] = useState<string>();
	const [botDeliveries, setBotDeliveries] = useState<Map<string, BotWebhookDeliveryRecord[]>>(
		() => new Map(Object.entries(initialBotsFixture.deliveriesByWebhook)),
	);
	const [botItemsByBot, setBotItemsByBot] = useState<Record<string, BotItemDetail[]>>(() =>
		Object.fromEntries(Object.entries(initialBotsFixture.itemsByBot).map(([id, list]) => [id, [...list]])),
	);
	const botItemsRef = useRef(botItemsByBot);
	botItemsRef.current = botItemsByBot;
	const [botItemsVersion, setBotItemsVersion] = useState(0);
	const apiInContext = useContext(ApiContext);
	const queryClient = useQueryClient();
	useEffect(() => {
		if (!apiInContext) return;
		queryClient.setQueryData(["documents", "facts", apiInContext.url(""), "doc_Rs8pLm2QxV5tYb9KdN3wHc"], {
			state: "ready",
			summary: {
				id: "doc_Rs8pLm2QxV5tYb9KdN3wHc",
				title: "Pika 0.12.0 Release Spec",
				type: "text",
				updatedAt: BASE_TIME - 60_000,
			},
		});
	}, [apiInContext, queryClient]);
	const botDocPlaces = useMemo<DocumentPlaces | undefined>(
		() => (apiInContext ? { server: serverAddress(apiInContext.url("")), open: noop, openFull: noop } : undefined),
		[apiInContext],
	);
	const [settingsSection, setSettingsSection] = useState<ClientSettingsSection | null>(null);
	const [majorMode, setMajorMode] = useState<MajorMode>("agent");
	const [sidebarOpen, setSidebarOpen] = useState(true);
	const [sidebarWidth, setSidebarWidth] = useState<number | null>(null);
	const [highlightsOpen, setHighlightsOpen] = useState(initialParams.state === "inspector");
	const [hoveringRail, setHoveringRail] = useState(false);
	const [modelOverride, setModelOverride] = useState<{
		provider?: string;
		model?: string;
		thinking?: AgentThinkingLevel;
		serviceTier?: ServiceTier;
	}>({});
	const [readyState, setReadyState] = useState<string | null>(null);
	const stageRef = useRef<HTMLDivElement>(null);

	// Sync `<html data-theme>` cleanly on mount and whenever toggled.
	useEffect(() => {
		applyThemePreference(theme);
	}, [theme]);

	// Keep URL query params aligned with interactive dev bar controls.
	useEffect(() => {
		if (typeof window === "undefined") return;
		const url = new URL(window.location.href);
		url.searchParams.set("preset", preset);
		url.searchParams.set("theme", theme);
		url.searchParams.set("state", studioState);
		if (domain !== "agents") url.searchParams.set("domain", domain);
		else url.searchParams.delete("domain");
		window.history.replaceState(null, "", `${url.pathname}?${url.searchParams.toString()}`);
	}, [domain, preset, studioState, theme]);

	const scenario = useMemo(() => buildScenario(preset), [preset]);
	const forceUnmatched = studioState === "model-unmatched" && preset !== "messy";
	const forceBenchmark = studioState === "model-benchmark" && preset === "messy";

	// Ensure deterministic providers/active model when jumping directly into benchmark/unmatched states.
	const effectiveProviders = useMemo(
		() => (forceUnmatched ? CUSTOM_GATEWAY_PROVIDERS : forceBenchmark ? FRONTIER_PROVIDERS : scenario.providers),
		[forceBenchmark, forceUnmatched, scenario.providers],
	);

	const activeAgent = useMemo<AgentInfo>(
		() => ({
			...scenario.agent,
			provider: modelOverride.provider ?? (forceUnmatched ? "gateway" : forceBenchmark ? "anthropic" : scenario.agent.provider),
			model: modelOverride.model ?? (forceUnmatched ? "grok47-500k" : forceBenchmark ? "claude-fable-5-2" : scenario.agent.model),
			thinking: modelOverride.thinking ?? scenario.agent.thinking,
			serviceTier: modelOverride.serviceTier ?? scenario.agent.serviceTier,
		}),
		[forceBenchmark, forceUnmatched, modelOverride, scenario.agent],
	);

	const [pendingRequests, setPendingRequests] = useState<PendingAgentUIRequest[]>(scenario.agent.pendingRequests);
	const [orchOverride, setOrchOverride] = useState<OrchestrationStateSnapshot | undefined>(undefined);
	useEffect(() => {
		setPendingRequests(scenario.agent.pendingRequests);
		setOrchOverride(undefined);
	}, [scenario.agent.pendingRequests, scenario.thread.orchestrationState]);

	const effectiveOrchState = orchOverride ?? scenario.thread.orchestrationState;

	const agentViewQuestionState = initialParams.questionState?.startsWith("agent-view-") ? initialParams.questionState : undefined;
	const machineWithBot = initialParams.questionState === "machine-with-bot";
	const agentWithRequests = useMemo<AgentInfo>(() => {
		let nextModes = [...(activeAgent.sessionModes ?? [])];
		if (effectiveOrchState !== undefined) {
			nextModes = nextModes.filter((m) => m !== "swarm");
			if (effectiveOrchState.swarmActive) nextModes.push("swarm");
		}
		if (agentViewQuestionState || machineWithBot) {
			// Matches the real payload sent by `packages/pika-node/src/agent-host.ts:1087-1105` (q1..q3, opt1..opt4, no `recommended`).
			const demoAsk: PendingAgentUIRequest = {
				id: "req-agent-demo",
				method: "ask_user",
				title: "重放窗口补丁确认",
				payload: {
					title: "重放窗口补丁确认",
					questions: [
						{
							id: "q1",
							prompt: "重放窗口补丁要覆盖哪些时钟分支？",
							kind: "single",
							required: true,
							allowOther: true,
							options: [
								{ id: "opt1", label: "仅覆盖签名校验容差", description: "只改 300s 签名窗口为 305s。" },
								{ id: "opt2", label: "同时放宽心跳超时", description: "把重连心跳宽限期一并增加 5 秒。" },
								{ id: "opt3", label: "改用单调时钟测试夹具", description: "不修改生产窗口，统一重写计时器测试。" },
								{ id: "opt4", label: "仅在 CI 环境变量下放宽", description: "本地与生产保持严格 300s 窗口。" },
							],
						},
						{
							id: "q2",
							prompt: "Should the replay margin also apply to legacy webhook receipts?",
							kind: "single",
							required: true,
							allowOther: true,
							options: [
								{ id: "opt1", label: "Yes, share one constant" },
								{ id: "opt2", label: "Worker tests only" },
								{ id: "opt3", label: "Behind a config flag" },
								{ id: "opt4", label: "Defer to 0.12.1" },
							],
						},
						{
							id: "q3",
							prompt: "测试通过后是否直接向主分支发起合入前复核？",
							kind: "single",
							required: true,
							allowOther: true,
							options: [
								{ id: "opt1", label: "跑完全套 Rust 与 Worker 单测后回报" },
								{ id: "opt2", label: "先只跑受影响的 replay 用例" },
								{ id: "opt3", label: "附带压测基线对比报告" },
								{ id: "opt4", label: "仅保存补丁等待桌面端 QA 结论" },
							],
						},
					],
				},
				createdAt: BASE_TIME - 90_000,
			};
			return {
				...activeAgent,
				runState: agentViewQuestionState === "agent-view-lost" ? "running" : "waiting_approval",
				controller: {
					actorKind: "bot",
					actor: "bot",
					botId: "bot_pika_dev",
					conversationId: "cc_dev_home",
					controllerGeneration: 1,
				},
				sessionModes: nextModes,
				pendingRequests: agentViewQuestionState === "agent-view-lost" ? [] : [demoAsk],
			};
		}
		return { ...activeAgent, sessionModes: nextModes, pendingRequests };
	}, [activeAgent, agentViewQuestionState, effectiveOrchState, machineWithBot, pendingRequests]);

	const effectiveThread = useMemo<AgentThreadState>(
		() =>
			effectiveOrchState
				? {
						...scenario.thread,
						orchestrationState: effectiveOrchState,
					}
				: scenario.thread,
		[effectiveOrchState, scenario.thread],
	);
	const designOrchView = useMemo(
		() =>
			parseOrchestrationView(effectiveThread.orchestrationState, {
				swarmActive: Boolean(agentWithRequests.sessionModes?.includes("swarm")),
			}),
		[agentWithRequests.sessionModes, effectiveThread.orchestrationState],
	);

	// Sync inspector state & deterministically open the requested popover when `studioState` changes.
	useEffect(() => {
		setHighlightsOpen(studioState === "inspector");
		setReadyState(null);
		const markReady = () => setReadyState(`${domain}:${preset}:${theme}:${studioState}`);

		if (domain !== "agents" || studioState === "idle" || studioState === "inspector") {
			const raf = requestAnimationFrame(markReady);
			return () => cancelAnimationFrame(raf);
		}

		let cancelled = false;
		let attempts = 0;
		let timer: ReturnType<typeof setTimeout> | null = null;

		const openTargetPopover = () => {
			if (cancelled) return;
			const stage = stageRef.current;
			if (!stage) return;

			if (studioState === "telemetry") {
				if (document.querySelector<HTMLElement>("[data-hud-telemetry-popover][data-open='true']")) return markReady();
				stage.querySelector<HTMLButtonElement>("[data-hud-telemetry-trigger]")?.click();
			} else if (studioState === "model-unmatched" || studioState === "model-benchmark") {
				const expectedLayout = studioState === "model-benchmark" ? "split" : "single";
				if (document.querySelector<HTMLElement>("[data-model-intelligence-panel]")?.dataset.pickerLayout === expectedLayout) {
					return markReady();
				}
				if (!document.querySelector("[data-model-picker-popover]")) {
					stage.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")?.click();
				}
			}

			if (attempts < 12) {
				attempts += 1;
				timer = setTimeout(openTargetPopover, 50);
			} else {
				markReady();
			}
		};

		const raf = requestAnimationFrame(() => {
			timer = setTimeout(openTargetPopover, 30);
		});
		return () => {
			cancelled = true;
			cancelAnimationFrame(raf);
			if (timer !== null) clearTimeout(timer);
		};
	}, [domain, preset, studioState, theme]);

	const place = useMemo(() => placeKey(scenario.checkout.id, scenario.checkout.path), [scenario.checkout.id, scenario.checkout.path]);
	const builtRailNode = useMemo(
		() => railNode(scenario.nodeId, [scenario.checkout], { keyOf: () => `repo:${scenario.checkout.name}`, rows: new Map() }),
		[scenario.checkout, scenario.nodeId],
	);

	const nodeViews = useMemo<readonly NodeView[]>(
		() => [
			{
				info: { id: scenario.nodeId, name: scenario.nodeName, online: true },
				link: {
					kind: "ready",
					welcome: {
						home: scenario.home,
						role: "admin",
						buildNumber: 2,
						activeRuns: 0,
						capabilities: ["terminal", "files", "agent", "browser", "desktop", "rtc"],
					},
				} as unknown as NodeView["link"],
				terminals: [],
				listed: true,
				agents: [agentWithRequests, ...scenario.siblingAgents, ...initialBotsFixture.botAgents],
				agentsListed: true,
				agentThreads: initialBotsFixture.botThreads,
				checkouts: [scenario.checkout],
				epoch: 1,
			},
			{
				info: { id: "gpu-dev", name: "gpu-dev-01", host: "10.0.14.8", online: false },
				link: { kind: "idle" },
				terminals: [],
				listed: false,
				agents: [...initialBotsFixture.offlineBotAgents],
				agentsListed: false,
				checkouts: [],
				epoch: 1,
			},
		],
		[
			agentWithRequests,
			initialBotsFixture.botAgents,
			initialBotsFixture.botThreads,
			initialBotsFixture.offlineBotAgents,
			scenario.checkout,
			scenario.home,
			scenario.nodeId,
			scenario.nodeName,
			scenario.siblingAgents,
		],
	);

	const botsList = useMemo<BotRecord[]>(
		() =>
			Object.values(botDetails).map((entry) => ({
				...entry.bot,
				openNeedsCount: entry.bot.openNeedsCount ?? entry.needs.filter((n) => n.status === "open").length,
			})),
		[botDetails],
	);
	const [botAttentionItems, setBotAttentionItems] = useState(() => {
		const base = [...initialBotsFixture.attention];
		const demoAgentQ = initialBotsFixture.closedAttention?.find((entry) => entry.itemId === "agentq_demo_with_bot");
		if (demoAgentQ && (initialParams.questionState === "agent-open" || initialParams.questionState === "agent-offline")) {
			base.unshift({
				...demoAgentQ,
				state: "open",
				status: "open",
				createdAt: demoAgentQ.createdAt - 4 * 60 * 60_000,
				...(demoAgentQ.agent
					? {
							agent: {
								...demoAgentQ.agent,
								nodeId: initialParams.questionState === "agent-offline" ? "gpu-dev" : demoAgentQ.agent.nodeId,
								online: initialParams.questionState !== "agent-offline",
							},
						}
					: {}),
			});
		}
		if (demoAgentQ && agentViewQuestionState && agentViewQuestionState !== "agent-view-lost") {
			const viewState =
				agentViewQuestionState === "agent-view-open" || agentViewQuestionState === "agent-view-offline"
					? ("open" as const)
					: agentViewQuestionState === "agent-view-sending"
						? ("answered" as const)
						: ("with_bot" as const);
			base.unshift({
				...demoAgentQ,
				id: "agentq_demo_agent_view",
				itemId: "agentq_demo_agent_view",
				state: viewState,
				status: viewState,
				agent: {
					nodeId: scenario.nodeId,
					agentId: scenario.agent.agentId,
					requestId: "req-agent-demo",
					name: scenario.agent.name,
					online: agentViewQuestionState !== "agent-view-offline",
				},
			});
		}
		return base;
	});
	const botAttentionItemsRef = useRef(botAttentionItems);
	botAttentionItemsRef.current = botAttentionItems;
	const [botAttentionLost, setBotAttentionLost] = useState<readonly LostAttentionItem[]>(() => {
		if (agentViewQuestionState !== "agent-view-lost") return [];
		const demoAgentQ = initialBotsFixture.closedAttention?.find((entry) => entry.itemId === "agentq_demo_with_bot");
		if (!demoAgentQ) return [];
		return [
			{
				item: {
					...demoAgentQ,
					id: "agentq_demo_agent_view",
					itemId: "agentq_demo_agent_view",
					state: "resolved",
					status: "resolved",
					answers: ["仅覆盖签名校验容差", "Yes, share one constant", "跑完全套 Rust 与 Worker 单测后回报"],
					answeredFrom: "bot",
					delivery: "delivered",
					resolvedAt: BASE_TIME - 10_000,
					agent: {
						nodeId: scenario.nodeId,
						agentId: scenario.agent.agentId,
						requestId: "req-agent-demo",
						name: scenario.agent.name,
						online: true,
					},
				},
				code: "already_answered",
			},
		];
	});
	const [demoDrafts] = useState(() => {
		const drafts = new MessageDrafts(new Outbox(createMemoryDevice()));
		if (agentViewQuestionState === "agent-view-lost") {
			drafts.answers.write("attention", "agentq_demo_agent_view", {
				answers: {
					"0": { selected: [], otherActive: true, otherText: "先在 staging 验证 305s 容差，再决定是否放宽" },
					"1": { selected: ["1"], otherActive: false, otherText: "" },
					"2": { selected: [], otherActive: true, otherText: "先只跑 replay 用例，今晚再跑全套" },
				},
				note: "",
				noteOpen: false,
			});
		}
		return drafts;
	});
	const forgetDemoAttention = useCallback((itemId: string) => {
		setBotAttentionLost((prev) => prev.filter((entry) => entry.item.itemId !== itemId));
	}, []);
	const botAttention = useMemo<BotAttentionFeed>(
		() => ({
			items: botAttentionItems,
			lost: botAttentionLost,
			loading: false,
			error: null,
			unsupported: false,
			refresh: noop,
			forget: forgetDemoAttention,
		}),
		[botAttentionItems, botAttentionLost, forgetDemoAttention],
	);
	const activeBotItemsFeed = useMemo<BotItemsFeed>(() => {
		if (initialParams.itemsState === "loading") {
			return {
				...(selectedBotId ? { botId: selectedBotId } : {}),
				items: [],
				closed: [],
				closedCount: 0,
				loading: true,
				loaded: false,
				error: null,
				version: botItemsVersion,
				refresh: asyncNoop,
			};
		}
		const baseList = selectedBotId ? (botItemsByBot[selectedBotId] ?? []) : [];
		const list =
			initialParams.itemsState === "long" && selectedBotId
				? [
						...baseList,
						...Array.from({ length: 24 }, (_, idx) => {
							const no = 100 + idx;
							const statuses = ["planned", "in_progress", "waiting", "done"] as const;
							const status = statuses[idx % statuses.length]!;
							const closedAt = status === "done" ? BASE_TIME - (idx + 1) * 3_600_000 : undefined;
							return {
								no,
								title:
									idx % 3 === 0
										? `核对长列表滚动时的看板列头固定效果 #${no}`
										: `Verify sticky Board column header and card contrast under long list #${no}`,
								status,
								links: [],
								body: "",
								notes:
									status === "waiting"
										? [{ at: BASE_TIME - idx * 600_000, by: "bot" as const, status, text: "Waiting on CI run" }]
										: [],
								createdAt: BASE_TIME - (idx + 2) * 3_600_000,
								updatedAt: BASE_TIME - (idx + 1) * 1_800_000,
								...(closedAt !== undefined ? { closedAt } : {}),
							};
						}),
					]
				: baseList;
		const open = list
			.filter((item) => !isClosedBotItemStatus(item.status))
			.map(summarizeBotItem)
			.sort((a, b) => b.updatedAt - a.updatedAt || b.no - a.no);
		const closed = list
			.filter((item) => isClosedBotItemStatus(item.status))
			.map(summarizeBotItem)
			.sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt) || b.no - a.no);
		return {
			...(selectedBotId ? { botId: selectedBotId } : {}),
			items: open,
			closed,
			closedCount: closed.length,
			loading: false,
			loaded: true,
			error: initialParams.itemsState === "error" ? "HTTP 503" : null,
			version: botItemsVersion,
			refresh: asyncNoop,
		};
	}, [botItemsByBot, botItemsVersion, initialParams.itemsState, selectedBotId]);
	const handleDemoLoadBotItem = useCallback(
		async (botId: string, no: number) => {
			const found = (botItemsRef.current[botId] ?? []).find((item) => item.no === no);
			if (!found) throw new Error("Item not found");
			const live = botAttentionItemsRef.current.filter((entry) => entry.botId === botId && entry.item?.no === no);
			const liveIds = new Set(live.map((entry) => entry.itemId));
			const closed = (initialBotsFixture.closedAttention ?? []).filter(
				(entry) => entry.botId === botId && entry.item?.no === no && !liveIds.has(entry.itemId),
			);
			return { item: found, questions: [...live, ...closed] };
		},
		[initialBotsFixture.closedAttention],
	);
	const handleDemoCreateBotItem = useCallback(async (botId: string, input: CreateBotItemRequest): Promise<BotItemDetail> => {
		const trimmedTitle = input.title.trim();
		if (!trimmedTitle) throw new ApiError(400, "title is required", { error: "bad_request" });
		if ([...trimmedTitle].length > 200) throw new ApiError(400, "title must be at most 200 characters", { error: "bad_request" });
		if (input.body && new TextEncoder().encode(input.body).length > 8_192) {
			throw new ApiError(400, "body must be at most 8192 bytes", { error: "bad_request" });
		}
		if (input.note && [...input.note.trim()].length > 1_000) {
			throw new ApiError(400, "note must be at most 1000 characters", { error: "bad_request" });
		}
		if (input.links) {
			if (input.links.length > 8) throw new ApiError(400, "at most 8 links", { error: "bad_request" });
			for (const link of input.links) {
				if (parseBotItemLink(link).kind === "unknown") {
					throw new ApiError(400, `unknown link "${link}"`, { error: "bad_request" });
				}
			}
		}
		const now = Date.now();
		const list = botItemsRef.current[botId] ?? [];
		const nextNo = list.reduce((max, item) => Math.max(max, item.no), 0) + 1;
		const status = input.status ?? "planned";
		const noteText = input.note?.trim();
		const notes = noteText ? [{ at: now, by: "owner" as const, status, text: noteText }] : [];
		const created: BotItemDetail = {
			no: nextNo,
			title: trimmedTitle,
			status,
			...(noteText ? { note: noteText } : {}),
			links: [...(input.links ?? [])],
			body: input.body ?? "",
			notes,
			createdAt: now,
			updatedAt: now,
			...(isClosedBotItemStatus(status) ? { closedAt: now } : {}),
		};
		setBotItemsByBot((prev) => ({ ...prev, [botId]: [created, ...(prev[botId] ?? [])] }));
		setBotItemsVersion((n) => n + 1);
		return created;
	}, []);
	const handleDemoDeleteBotItem = useCallback(async (botId: string, no: number): Promise<void> => {
		setBotItemsByBot((prev) => ({
			...prev,
			[botId]: (prev[botId] ?? []).filter((item) => item.no !== no),
		}));
		setBotItemsVersion((n) => n + 1);
	}, []);
	const handleDemoUpdateBotItem = useCallback(
		async (botId: string, no: number, input: UpdateBotItemRequest): Promise<BotItemDetail> => {
			const now = Date.now();
			const existing = (botItemsRef.current[botId] ?? []).find((item) => item.no === no);
			if (!existing) throw new Error("Item not found");
			const status = input.status ?? existing.status;
			const closedAt = isClosedBotItemStatus(status) ? (existing.closedAt ?? now) : undefined;
			const noteText = input.note?.trim();
			const notes = noteText
				? [...existing.notes, { at: now, by: "owner" as const, status, text: noteText }].slice(-20)
				: existing.notes;
			const updated: BotItemDetail = {
				...existing,
				...(input.title !== undefined ? { title: input.title.trim() } : {}),
				...(input.body !== undefined ? { body: input.body } : {}),
				...(input.links !== undefined ? { links: [...input.links] } : {}),
				status,
				notes,
				updatedAt: now,
				...(closedAt !== undefined ? { closedAt } : {}),
			};
			if (closedAt === undefined) delete updated.closedAt;
			const latest = [...notes].reverse().find((n) => n.status === status && n.text.trim())?.text;
			if (latest) updated.note = latest;
			else delete updated.note;
			setBotItemsByBot((prev) => ({
				...prev,
				[botId]: (prev[botId] ?? []).map((item) => (item.no === no ? updated : item)),
			}));
			setBotItemsVersion((n) => n + 1);
			return updated;
		},
		[],
	);
	const totalDemoBotNeeds = useMemo(
		() => botsList.reduce((sum, item) => sum + selectBotNeeds(botAttention, item).count, 0),
		[botAttention, botsList],
	);
	const botConversations = useMemo(() => Object.values(botDetails).flatMap((entry) => entry.conversations ?? []), [botDetails]);
	const botHomeId = selectedBotId ? resolveHomeConversation(selectedBotId, botConversations)?.id : undefined;
	const botChat = selectedBotId ? botChats[selectedBotId] : undefined;
	const botConversationId = botChat ? botChat.convId : botHomeId;
	const botDraftIntent = botChat ? ("new" as const) : ("home" as const);
	/** Answers what an open Bot chat reads, from the fixture. */
	const botCloudClient = useMemo(
		() =>
			new CloudApiClient(
				new PikaApi("", async (input) => {
					const url = String(input);
					const attMatch = /\/api\/v1\/attention\/([^/?]+)$/.exec(url);
					if (attMatch) {
						const id = decodeURIComponent(attMatch[1]!);
						const found =
							botAttentionItems.find((entry) => entry.itemId === id) ??
							initialBotsFixture.closedAttention?.find((entry) => entry.itemId === id);
						if (!found) return Response.json({ error: "not_found" }, { status: 404 });
						return Response.json({ item: found });
					}
					const [, id, messages] = /\/cloud\/conversations\/([^/?]+)(\/messages)?/.exec(url) ?? [];
					const conv = initialBotsFixture.conversations.find((item) => item.id === id);
					if (!conv) return Response.json({ error: "not_found" }, { status: 404 });
					return Response.json(messages ? { items: initialBotsFixture.messages[conv.id] ?? [], hasMoreBefore: false } : conv);
				}),
			),
		[botAttentionItems, initialBotsFixture],
	);
	const showBotChat = useCallback((botId: string, convId?: string) => {
		setBotBoardFor(undefined);
		setSelectedBotId(botId);
		setBotChats((prev) => ({ ...prev, [botId]: convId ? { convId } : {} }));
	}, []);
	const showBotHomeChat = useCallback((botId: string) => {
		setBotBoardFor(undefined);
		setSelectedBotId(botId);
		setBotChats(({ [botId]: _left, ...rest }) => rest);
	}, []);
	const [cloudItems, setCloudItems] = useState(() => [...DESIGN_CLOUD_CONVERSATIONS]);
	const [selectedCloudId, setSelectedCloudId] = useState<string | undefined>(() => DESIGN_CLOUD_CONVERSATIONS[0]?.id);
	const [cloudDraft, setCloudDraft] = useState(false);
	const designCloudCtrl = useMemo(
		() =>
			createDesignCloudController(cloudItems, selectedCloudId, cloudDraft, {
				onSelect: (id) => {
					setCloudDraft(false);
					setSelectedCloudId(id);
				},
				onNewDraft: () => {
					setCloudDraft(true);
					setSelectedCloudId(undefined);
				},
				onPatch: (id, patch) => {
					setCloudItems((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
				},
			}),
		[cloudDraft, cloudItems, selectedCloudId],
	);
	const activeBotDetail: BotDetailData | null = selectedBotId ? (botDetails[selectedBotId] ?? null) : null;
	const botProvidersByNode = useMemo(
		() => new Map<string, readonly HarnessModelProvider[]>([[scenario.nodeId, FRONTIER_PROVIDERS]]),
		[scenario.nodeId],
	);

	const handleDemoCreateBot = useCallback(async (input: CreateBotRequest) => {
		const now = Date.now();
		const id = `bot_${now}`;
		const bot: BotRecord = {
			id,
			slug:
				input.slug ??
				input.name
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.replace(/^-|-$/g, ""),
			name: input.name,
			...(input.description ? { description: input.description } : {}),
			hostNodeId: input.hostNodeId ?? null,
			hostGeneration: 1,
			soulMd: input.soulMd ?? `# ${input.name}\n\n${input.description ?? "Autonomous assistant."}`,
			memoryMd: input.memoryMd ?? "",
			hasUndo: false,
			permissionMode: input.permissionMode ?? "propose-only",
			enabled: input.enabled ?? true,
			revision: 1,
			createdAt: now,
			updatedAt: now,
			openNeedsCount: 0,
		};
		setBotDetails((prev) => ({ ...prev, [id]: { bot, automations: [], webhooks: [], runs: [], needs: [] } }));
		setSelectedBotId(id);
	}, []);

	const handleDemoUpdateBot = useCallback(async (botId: string, input: UpdateBotRequest) => {
		setBotDetails((prev) => {
			const cur = prev[botId];
			if (!cur) return prev;
			const memoryChanged = input.memoryMd !== undefined && input.memoryMd !== cur.bot.memoryMd;
			return {
				...prev,
				[botId]: {
					...cur,
					bot: {
						...cur.bot,
						...input,
						hasUndo: memoryChanged ? true : cur.bot.hasUndo,
						revision: cur.bot.revision + 1,
						updatedAt: Date.now(),
					},
				},
			};
		});
	}, []);

	const handleDemoDeleteBot = useCallback(async (botId: string) => {
		setBotDetails((prev) => {
			const next = { ...prev };
			delete next[botId];
			const remaining = Object.keys(next);
			setSelectedBotId((cur) => (cur === botId ? remaining[0] : cur));
			return next;
		});
	}, []);

	const handleDemoUndoMemory = useCallback(async (botId: string) => {
		setBotDetails((prev) => {
			const cur = prev[botId];
			if (!cur) return prev;
			return {
				...prev,
				[botId]: {
					...cur,
					bot: { ...cur.bot, hasUndo: false, updatedAt: Date.now() },
				},
			};
		});
	}, []);

	const handleDemoCreateAutomation = useCallback(async (botId: string, input: CreateBotAutomationRequest) => {
		const now = Date.now();
		const auto: BotAutomation = {
			id: `auto_${now}`,
			botId,
			name: input.name,
			prompt: input.prompt,
			triggerKind: input.triggerKind,
			...(input.scheduleSpec ? { scheduleSpec: input.scheduleSpec } : {}),
			...(input.timezone ? { timezone: input.timezone } : {}),
			permissionMode: input.permissionMode ?? null,
			enabled: input.enabled ?? true,
			...(input.maxTurns ? { maxTurns: input.maxTurns } : {}),
			createdAt: now,
			updatedAt: now,
		};
		setBotDetails((prev) => {
			const cur = prev[botId];
			if (!cur) return prev;
			return { ...prev, [botId]: { ...cur, automations: [auto, ...cur.automations] } };
		});
	}, []);

	const handleDemoUpdateAutomation = useCallback(async (botId: string, autoId: string, input: UpdateBotAutomationRequest) => {
		setBotDetails((prev) => {
			const cur = prev[botId];
			if (!cur) return prev;
			return {
				...prev,
				[botId]: {
					...cur,
					automations: cur.automations.map((a) => (a.id === autoId ? { ...a, ...input, updatedAt: Date.now() } : a)),
				},
			};
		});
	}, []);

	const handleDemoDeleteAutomation = useCallback(async (botId: string, autoId: string) => {
		setBotDetails((prev) => {
			const cur = prev[botId];
			if (!cur) return prev;
			return { ...prev, [botId]: { ...cur, automations: cur.automations.filter((a) => a.id !== autoId) } };
		});
	}, []);

	const handleDemoTriggerRun = useCallback(
		async (botId: string, input: { automationId?: string; triggerKind?: BotRunTriggerKind; prompt?: string }) => {
			const now = Date.now();
			setBotDetails((prev) => {
				const cur = prev[botId];
				if (!cur) return prev;
				const run: BotRunRecord = {
					id: `run_${now}`,
					botId,
					automationId: input.automationId ?? null,
					hostNodeId: cur.bot.hostNodeId ?? null,
					triggerKind: input.triggerKind ?? "cron",
					permissionMode: cur.bot.permissionMode,
					status: "running",
					summary: "Manual run started from Design Studio…",
					startedAt: now,
					finishedAt: null,
				};
				return { ...prev, [botId]: { ...cur, runs: [run, ...cur.runs] } };
			});
		},
		[],
	);

	const handleDemoCreateWebhook = useCallback(async (botId: string, input: CreateBotWebhookRequest): Promise<BotWebhookSecretResponse> => {
		const now = Date.now();
		const id = `wh_${now}`;
		const secret = `whsec_demo_${Math.random().toString(16).slice(2, 18)}`;
		const webhook: BotWebhookRecord = {
			id,
			botId,
			name: input.name,
			provider: input.provider ?? "generic",
			secretPreview: `whsec_••••${secret.slice(-4)}`,
			ingestUrl: `https://pika.example.com/api/public/webhooks/${id}`,
			...(input.eventFilter ? { eventFilter: input.eventFilter } : {}),
			enabled: input.enabled ?? true,
			createdAt: now,
			updatedAt: now,
		};
		setBotDetails((prev) => {
			const cur = prev[botId];
			if (!cur) return prev;
			return { ...prev, [botId]: { ...cur, webhooks: [webhook, ...cur.webhooks] } };
		});
		return { webhook, secret };
	}, []);

	const handleDemoUpdateWebhook = useCallback(async (botId: string, hookId: string, input: UpdateBotWebhookRequest) => {
		setBotDetails((prev) => {
			const cur = prev[botId];
			if (!cur) return prev;
			return {
				...prev,
				[botId]: {
					...cur,
					webhooks: cur.webhooks.map((w) => (w.id === hookId ? { ...w, ...input, updatedAt: Date.now() } : w)),
				},
			};
		});
	}, []);

	const handleDemoDeleteWebhook = useCallback(async (botId: string, hookId: string) => {
		setBotDetails((prev) => {
			const cur = prev[botId];
			if (!cur) return prev;
			return { ...prev, [botId]: { ...cur, webhooks: cur.webhooks.filter((w) => w.id !== hookId) } };
		});
	}, []);

	const handleDemoRotateWebhook = useCallback(async (botId: string, hookId: string): Promise<BotWebhookSecretResponse> => {
		const secret = `whsec_rot_${Math.random().toString(16).slice(2, 18)}`;
		let updatedWebhook: BotWebhookRecord | undefined;
		setBotDetails((prev) => {
			const cur = prev[botId];
			if (!cur) return prev;
			return {
				...prev,
				[botId]: {
					...cur,
					webhooks: cur.webhooks.map((w) => {
						if (w.id !== hookId) return w;
						updatedWebhook = { ...w, secretPreview: `whsec_••••${secret.slice(-4)}`, updatedAt: Date.now() };
						return updatedWebhook;
					}),
				},
			};
		});
		const now = Date.now();
		const fallback: BotWebhookRecord = updatedWebhook ?? {
			id: hookId,
			botId,
			name: "Webhook",
			provider: "generic",
			secretPreview: `whsec_••••${secret.slice(-4)}`,
			enabled: true,
			createdAt: now,
			updatedAt: now,
		};
		return { webhook: fallback, secret };
	}, []);

	const handleDemoLoadDeliveries = useCallback(
		async (_botId: string, hookId: string): Promise<readonly BotWebhookDeliveryRecord[]> => {
			const existing = botDeliveries.get(hookId) ?? [];
			setBotDeliveries((prev) => new Map(prev).set(hookId, existing));
			return existing;
		},
		[botDeliveries],
	);

	const handleDemoResolveNeed = useCallback(
		async (_botId: string, itemId: string, action: AttentionResolveAction, payload?: NeedResolvePayload) => {
			const now = Date.now();
			const existing =
				botAttentionItems.find((item) => item.itemId === itemId) ??
				initialBotsFixture.closedAttention?.find((item) => item.itemId === itemId);
			if (initialParams.questionState === "error" && (existing?.kind === "bot_question" || existing?.kind === "agent_question") && action === "answer") {
				throw new ApiError(503, "Could not reach the server. Try again.");
			}
			if (initialParams.questionState === "409" && (existing?.kind === "bot_question" || existing?.kind === "agent_question") && action === "answer") {
				const winner = {
					...existing,
					state: "resolved" as const,
					status: "resolved" as const,
					answers: ["固定在 4.60", "Include in rc2", "附带脱敏摘要"],
					answeredFrom: "phone",
					delivery: "held" as const,
					resolvedAt: now,
				};
				setBotAttentionItems((prev) =>
					prev.some((item) => item.itemId === itemId)
						? prev.map((item) => (item.itemId === itemId ? winner : item))
						: [winner, ...prev],
				);
				setBotAttentionLost((prev) => [...prev.filter((entry) => entry.item.itemId !== itemId), { item: winner, code: "already_answered" }]);
				throw new ApiError(409, "attention item is already closed", { error: "already_answered", details: { item: winner } });
			}
			if (initialParams.questionState === "approval-cancelled" && existing?.kind === "host_approval" && action === "approve") {
				const message =
					"The settings of this tool changed after you were asked, so the approval was cancelled. The Bot may ask again.";
				const cancelled = { ...existing, state: "cancelled" as const, status: "cancelled" as const, resolvedAt: now };
				setBotAttentionItems((prev) => prev.map((item) => (item.itemId === itemId ? cancelled : item)));
				setBotAttentionLost((prev) => [
					...prev.filter((entry) => entry.item.itemId !== itemId),
					{ item: cancelled, code: "destination_changed", message },
				]);
				throw new ApiError(409, message, { error: "destination_changed", message, state: "cancelled" });
			}
			const isAgentQ = existing?.kind === "agent_question";
			const state: LostAttentionItem["item"]["state"] =
				isAgentQ && (action === "answer" || action === "dismiss")
					? "answered"
					: action === "dismiss"
						? "dismissed"
						: action === "deny"
							? "denied"
							: action === "approve"
								? "approved"
								: "resolved";
			const answers = payload && typeof payload === "object" && payload.answers ? [...payload.answers] : undefined;
			const answeredFrom = payload && typeof payload === "object" ? payload.from : undefined;
			const resolution = typeof payload === "string" ? payload : answers ? answers.join(" · ") : null;
			const targetBot = existing?.botId ? botDetails[existing.botId]?.bot : undefined;
			const delivery =
				isAgentQ && (action === "answer" || action === "dismiss")
					? ("pending" as const)
					: existing?.kind === "bot_question" && action === "answer"
						? initialParams.questionState === "sending"
							? ("pending" as const)
							: initialParams.questionState === "paused" || targetBot?.paused
								? ("held" as const)
								: ("delivered" as const)
						: undefined;
			const updated = existing
				? {
						...existing,
						state,
						status: state,
						resolution,
						...(answers ? { answers } : {}),
						...(answeredFrom ? { answeredFrom } : {}),
						...(delivery ? { delivery } : {}),
						...(isAgentQ && state === "answered" ? {} : { resolvedAt: now }),
					}
				: undefined;
			if (updated) {
				setBotAttentionItems((prev) =>
					prev.some((item) => item.itemId === itemId)
						? prev.map((item) => (item.itemId === itemId ? updated : item))
						: [updated, ...prev],
				);
			}
			return updated ? { ok: true, item: updated } : undefined;
		},
		[botAttentionItems, botDetails, initialBotsFixture.closedAttention, initialParams.questionState],
	);

	const many = useMemo(
		() => (initialParams.manyAgents ? buildManyAgents(nodeViews[0]!, agentWithRequests) : undefined),
		[agentWithRequests, initialParams.manyAgents, nodeViews],
	);
	const railAgentsList = useMemo<readonly RailAgent[]>(() => {
		if (many) return many.agents;
		const node = nodeViews[0]!;
		return [agentWithRequests, ...scenario.siblingAgents].map((item) => ({
			key: `${scenario.nodeId}\nagent:${item.agentId}`,
			node,
			agent: item,
			place,
			where: `${scenario.placeLabel} · ${scenario.checkout.name}`,
		}));
	}, [agentWithRequests, many, nodeViews, place, scenario.checkout.name, scenario.nodeId, scenario.placeLabel, scenario.siblingAgents]);

	const railAgentsMap = useMemo(() => new Map(railAgentsList.map((item) => [item.key, item])), [railAgentsList]);
	const [pickedKey, setPickedKey] = useState<string>();
	const selectedKey = pickedKey !== undefined && railAgentsMap.has(pickedKey) ? pickedKey : railAgentsList[0]?.key;
	const inbox = useInbox(railAgentsList, selectedKey, hoveringRail);

	const updateOrch = useCallback(
		(mutator: (current: OrchestrationStateSnapshot) => OrchestrationStateSnapshot) => {
			setOrchOverride((prev) => {
				const base: OrchestrationStateSnapshot = prev ??
					scenario.thread.orchestrationState ?? {
						version: 1,
						sessionId: scenario.agent.sessionId,
						updatedAt: Date.now(),
						swarmActive: false,
						board: { version: 1, sessionId: scenario.agent.sessionId, cards: [] },
						workers: [],
						herderRuns: [],
						councils: [],
					};
				return mutator(base);
			});
		},
		[scenario.agent.sessionId, scenario.thread.orchestrationState],
	);

	const handleCommand = useCallback(
		async (_agentId: string, command: AgentCommand) => {
			if (command.type === "set_model") {
				setModelOverride((prev) => ({
					...prev,
					provider: command.provider,
					model: command.modelId,
					...(command.thinking ? { thinking: command.thinking } : {}),
					...(command.serviceTier ? { serviceTier: command.serviceTier } : {}),
				}));
			} else if (command.type === "set_thinking_level") {
				setModelOverride((prev) => ({ ...prev, thinking: command.level }));
			} else if (command.type === "set_service_tier") {
				setModelOverride((prev) => ({ ...prev, serviceTier: command.serviceTier }));
			} else if (command.type === "orchestration") {
				if (command.action === "set_swarm") {
					updateOrch((cur) => ({ ...cur, swarmActive: command.enabled, updatedAt: Date.now() }));
				} else if (command.action === "board_clear") {
					updateOrch((cur) => ({
						...cur,
						updatedAt: Date.now(),
						board: {
							...cur.board,
							updatedAt: Date.now(),
							cards: cur.board.cards.filter((c) => c.status !== "done" && c.status !== "failed" && c.status !== "dropped"),
						},
					}));
				} else if (command.action === "worker_steer") {
					updateOrch((cur) => ({
						...cur,
						updatedAt: Date.now(),
						workers: cur.workers.map((w) =>
							w.id === command.workerId
								? {
										...w,
										status: w.status === "blocked" ? "running" : w.status,
										output: `${w.output ? `${w.output}\n\n` : ""}> **Steered:** ${command.message}`,
										updatedAt: Date.now(),
									}
								: w,
						),
					}));
				} else if (command.action === "worker_stop") {
					updateOrch((cur) => ({
						...cur,
						updatedAt: Date.now(),
						workers: cur.workers.map((w) => (w.id === command.workerId ? { ...w, status: "stopped", finishedAt: Date.now() } : w)),
					}));
				} else if (command.action === "herder_stop") {
					updateOrch((cur) => ({
						...cur,
						updatedAt: Date.now(),
						herderRuns: cur.herderRuns.map((r) =>
							r.runId === command.runId ? { ...r, status: "stopped", running: false, launchActive: false } : r,
						),
					}));
				} else if (command.action === "council_stop") {
					updateOrch((cur) => ({
						...cur,
						updatedAt: Date.now(),
						councils: cur.councils.map((c) => (c.councilId === command.councilId ? { ...c, status: "stopped", running: false } : c)),
					}));
				}
			}
		},
		[updateOrch],
	);

	const handleStopTask = useCallback(
		async (_agentId: string, target: StopTaskTarget): Promise<AgentStopTaskResult> => {
			if (target.kind === "worker") {
				const { workerId } = target;
				updateOrch((cur) => ({
					...cur,
					updatedAt: Date.now(),
					workers: cur.workers.map((w) =>
						w.id === workerId || w.parentId === workerId ? { ...w, status: "stopped", finishedAt: Date.now() } : w,
					),
				}));
				return { stopped: true, scope: target.kind, abortedIds: [workerId] };
			}
			if (target.kind === "herder_run" || target.kind === "herder_launch") {
				updateOrch((cur) => ({
					...cur,
					updatedAt: Date.now(),
					herderRuns: cur.herderRuns.map((r) =>
						r.runId === target.runId ? { ...r, status: "stopped", running: false, launchActive: false } : r,
					),
				}));
				return { stopped: true, scope: target.kind, abortedIds: [target.runId] };
			}
			updateOrch((cur) => ({
				...cur,
				updatedAt: Date.now(),
				councils: cur.councils.map((c) => (c.councilId === target.councilId ? { ...c, status: "stopped", running: false } : c)),
			}));
			return { stopped: true, scope: target.kind, abortedIds: [target.councilId] };
		},
		[updateOrch],
	);

	const handleRespond = useCallback(async (_agentId: string, requestId: string) => {
		setPendingRequests((prev) => prev.filter((item) => item.id !== requestId));
	}, []);

	const toggleTheme = () => setTheme((cur) => (cur === "dark" ? "light" : "dark"));
	const openInspector = () => {
		setHighlightsOpen(true);
		setStudioState("inspector");
	};
	const handleSelectPreset = (next: StudioPreset) => {
		setModelOverride({});
		setPreset(next);
	};
	const handleSelectState = (next: StudioState) => {
		setModelOverride({});
		if (next === "model-benchmark" && preset === "messy") setPreset("dense");
		else if (next === "model-unmatched" && preset !== "messy") setPreset("messy");
		setStudioState(next);
	};

	const isReady = readyState === `${domain}:${preset}:${theme}:${studioState}`;

	return (
		<MessageDraftsContext.Provider value={demoDrafts}>
			<div
				className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-page text-ink"
				data-design-playground=""
				data-design-preset={preset}
				data-design-theme={theme}
				data-design-state={studioState}
				data-design-ready={isReady ? "true" : "false"}
			>
			{initialParams.showControls && (
				<div
					className="flex h-7 shrink-0 items-center justify-between gap-3 border-b border-line bg-sidebar px-3 font-sans text-meta select-none"
					data-design-controls=""
				>
					<div className="flex min-w-0 items-center gap-2">
						<span className="font-mono font-medium text-muted">/__design</span>
						<span className="h-3 w-px bg-line-strong" aria-hidden="true" />
						<ControlGroup label="Preset" items={PRESETS} value={preset} attr="data-studio-preset" onChange={handleSelectPreset} />
						<span className="h-3 w-px bg-line-strong" aria-hidden="true" />
						<ControlGroup label="Visual state" items={STATES} value={studioState} attr="data-studio-state" onChange={handleSelectState} />
					</div>

					<div className="flex shrink-0 items-center gap-1">
						<Button type="button" variant="ghost" size="xs" onClick={toggleTheme} data-studio-theme-toggle="">
							{theme === "dark" ? "Dark" : "Light"}
						</Button>
					</div>
				</div>
			)}

			<div className="min-h-0 flex-1">
				<WorkspaceFrame
					darwinDesktop={initialParams.darwinDesktop}
					column={{
						open: sidebarOpen,
						onOpenChange: setSidebarOpen,
						width: sidebarWidth,
						onWidthChange: setSidebarWidth,
						...(inbox.layout.needs.length > 0 ? { waiting: needYou(inbox.layout.needs.length) } : {}),
					}}
					activityRail={
						<ActivityRail
							domain={domain}
							onSelectDomain={(next) => setDomain((cur) => (next === "fleet" && cur === "fleet" ? "agents" : next))}
							socket="open"
							online={1}
							nodes={2}
							botNeeds={totalDemoBotNeeds}
							settingsOpen={Boolean(settingsSection)}
							onSettings={() => setSettingsSection((cur) => (cur ? null : "appearance"))}
						/>
					}
					sidebar={
						domain === "fleet" ? undefined : domain === "conversations" ? (
							<ConversationsSidebar
								cloudEnabled
								conversations={designCloudCtrl.conversations}
								{...(designCloudCtrl.selectedId ? { selectedId: designCloudCtrl.selectedId } : {})}
								isDraft={designCloudCtrl.draftMode}
								onSelect={designCloudCtrl.selectConversation}
								onNewConversation={designCloudCtrl.startNewDraft}
								onTogglePin={(conv) => void designCloudCtrl.patchConversation(conv.id, { pinned: !conv.pinned })}
								onRepairArchive={(conv) => void designCloudCtrl.repairArchive(conv.id)}
								onExport={(conv) => void designCloudCtrl.exportConversation(conv.id)}
							/>
						) : domain === "bots" ? (
							<BotsSidebar
								bots={botsList}
								nodes={nodeViews}
								attention={botAttention}
								conversations={botConversations}
								{...(selectedBotId ? { selectedBotId } : {})}
								{...(botConversationId ? { selectedConversationId: botConversationId } : {})}
								draftIntent={botDraftIntent}
								onSelectBot={(botId) => {
									setBotBoardFor(undefined);
									setSelectedBotId(botId);
								}}
								onOpenHomeChat={showBotHomeChat}
								onSelectConversation={showBotChat}
								onOpenAgent={() => setDomain("agents")}
								onOpenSwitcher={(botId) => {
									setBotBoardFor(undefined);
									setSelectedBotId(botId);
									setBotSwitcherOpen(true);
								}}
								onCreateBot={handleDemoCreateBot}
							/>
						) : (
							<AgentRail
								nodes={many?.nodes ?? [nodeViews[0]!]}
								agents={railAgentsMap}
								inbox={inbox}
								{...(selectedKey ? { selected: selectedKey } : {})}
								currentNode={scenario.nodeId}
								currentPlace={place}
								railNodeOf={(id) => (many ? many.railNodes.get(id) : builtRailNode)}
								homeOf={() => scenario.home}
								onHover={setHoveringRail}
								onAgent={setPickedKey}
								onNode={noop}
								onPlace={noop}
								canClosePane={() => false}
								onClosePane={noop}
								onKill={noop}
								onNewThread={noop}
								canNewThread
								attentionItems={botAttentionItems.filter(isOpenAttentionItem)}
								lostAttention={botAttentionLost}
								onResolveAttention={async (itemId, req) => {
									const payload: NeedResolvePayload | undefined =
										req.action === "answer" && req.answers && req.from
											? { answers: req.answers, from: req.from }
											: (req.reason ?? req.resolution);
									await handleDemoResolveNeed("", itemId, req.action, payload);
								}}
								onForgetAttention={forgetDemoAttention}
							/>
						)
					}
					overlays={
						settingsSection && (
							<ClientSettingsView
								section={settingsSection}
								onSelectSection={setSettingsSection}
								onClose={() => setSettingsSection(null)}
								darwinDesktop={initialParams.darwinDesktop}
								socket="open"
								onlineNodes={1}
								totalNodes={2}
								version="0.2.0"
							/>
						)
					}
				>
					<div ref={stageRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
						{domain === "conversations" ? (
							<CloudConversationCanvas ctrl={designCloudCtrl} onOpenCloudSettings={() => setSettingsSection("models")} onQuickOpen={noop} />
						) : domain === "bots" ? (
							<DocumentPlacesContext.Provider value={botDocPlaces}>
								<BotsCanvas
									bots={botsList}
									detail={activeBotDetail}
									nodes={nodeViews}
									projects={BOT_PROJECTS}
									cloudClient={botCloudClient}
									attention={botAttention}
									onResolveAttention={async (itemId, req) => {
										const payload: NeedResolvePayload | undefined =
											req.action === "answer" && req.answers && req.from
												? { answers: req.answers, from: req.from }
												: req.action === "dismiss" && req.from
													? { from: req.from }
													: (req.reason ?? req.resolution);
										return handleDemoResolveNeed(selectedBotId ?? "", itemId, req.action, payload);
									}}
									onGetAttention={async (itemId) => {
										if (initialParams.questionState === "load-error" && itemId === "att-dev-earlier-question") {
											throw new ApiError(503, "Could not load this question. Try again.");
										}
										const found =
											botAttentionItems.find((entry) => entry.itemId === itemId) ??
											initialBotsFixture.closedAttention?.find((entry) => entry.itemId === itemId);
										if (!found) throw new ApiError(404, "not_found", { error: "not_found" });
										if (initialParams.questionState === "agent-unused-owner" && itemId === "agentq_demo_unused") {
											return {
												item: {
													...found,
													answeredFrom: "bot",
													unused: { answers: ["保留旧窗口并加特例"], from: "chat" },
												},
											};
										}
										if (initialParams.questionState === "agent-dismissed-cancelled") {
											if (itemId === "agentq_demo_unused") {
												return {
													item: {
														...found,
														state: "dismissed",
														status: "dismissed",
														answers: undefined,
														unused: undefined,
													},
												};
											}
											if (itemId === "agentq_demo_with_bot") {
												return {
													item: {
														...found,
														state: "cancelled",
														status: "cancelled",
														answers: undefined,
														unused: undefined,
													},
												};
											}
										}
										return { item: found };
									}}
									items={activeBotItemsFeed}
									onLoadItem={handleDemoLoadBotItem}
									onCreateItem={handleDemoCreateBotItem}
									onUpdateItem={handleDemoUpdateBotItem}
									onDeleteItem={handleDemoDeleteBotItem}
									{...(botConversationId ? { selectedConversationId: botConversationId } : {})}
									draftIntent={botDraftIntent}
									onSelectConversation={showBotChat}
									switcherOpen={botSwitcherOpen}
									onSwitcherOpenChange={setBotSwitcherOpen}
									boardOpen={Boolean(selectedBotId && botBoardFor === selectedBotId)}
									onBoardOpenChange={(open) => setBotBoardFor(open && selectedBotId ? selectedBotId : undefined)}
									onOpenAgent={() => setDomain("agents")}
									onOpenDocument={noop}
									deliveriesByWebhook={botDeliveries}
									providersByNode={botProvidersByNode}
									clientRoleOf={() => "admin"}
									onConnectProvider={noop}
									onCreateBot={handleDemoCreateBot}
									onUpdateBot={handleDemoUpdateBot}
									onDeleteBot={handleDemoDeleteBot}
									onUndoMemory={handleDemoUndoMemory}
									onCreateAutomation={handleDemoCreateAutomation}
									onUpdateAutomation={handleDemoUpdateAutomation}
									onDeleteAutomation={handleDemoDeleteAutomation}
									onTriggerRun={handleDemoTriggerRun}
									onRunAutomation={(botId, automationId) => handleDemoTriggerRun(botId, { automationId })}
									onCreateWebhook={handleDemoCreateWebhook}
									onUpdateWebhook={handleDemoUpdateWebhook}
									onDeleteWebhook={handleDemoDeleteWebhook}
									onRotateWebhook={handleDemoRotateWebhook}
									onLoadDeliveries={handleDemoLoadDeliveries}
									onResolveNeed={async (...args) => {
										await handleDemoResolveNeed(...args);
									}}
									onSpawnBotChat={asyncNoop}
									onAttachAgent={noop}
									onDetachAgent={noop}
									onCommandAgent={asyncNoop}
									onRespondAgent={asyncNoop}
									onStopAgent={asyncNoop}
								/>
							</DocumentPlacesContext.Provider>
						) : machineWithBot ? (
							<>
								<WorkspaceTopStrip domain="agents" majorMode={majorMode} title={scenario.nodeName} />
								<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
									<MachineCanvas
										nodeView={nodeViews[0]!}
										client={null}
										home={scenario.home}
										canAgent
										clientRole="admin"
										pollIntervalMs={0}
										onSelectAgent={noop}
									/>
								</div>
							</>
						) : domain === "fleet" ? (
							<>
								<WorkspaceTopStrip domain="fleet" majorMode={majorMode} title="Active fleet" />
								<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
									<FleetCanvas
										socket="open"
										online={1}
										nodes={2}
										version="0.2.0"
										revision="b1f66f5"
										relayOn={false}
										nodeItems={[
											{ id: scenario.nodeId, name: scenario.nodeName, detail: "local", online: true },
											{ id: "gpu-dev", name: "gpu-dev-01", detail: "10.0.14.8", online: false },
										]}
										onManageNodes={() => setSettingsSection("nodes")}
									/>
								</div>
							</>
						) : preset === "worklog" ? (
							<WorklogVariantsPreview />
						) : preset === "streaming" ? (
							<StreamingPreview />
						) : preset === "ask" ? (
							<AskUserPreview />
						) : preset === "timeline" ? (
							<RunTimelinePreview />
						) : preset === "draft" ? (
							<>
								<WorkspaceTopStrip
									domain="agents"
									majorMode={majorMode}
									onSelectMajorMode={(entry) => entry !== "documents" && setMajorMode(entry)}
									title="pika"
									place={{ label: "main", detail: "", title: "pika: switch worktree", onOpen: noop }}
									onQuickOpen={noop}
								/>
								<ThreadTabShell
									mode="draft"
									mountKey="studio-draft"
									node={scenario.nodeId}
									nodeName={scenario.nodeName}
									home={scenario.home}
									connected
									clientRole="admin"
									providers={effectiveProviders}
									filePaths={CARREL_CHANGED_FILES.map((item) => item.path)}
									onAttach={noop}
									onDetach={noop}
									onCommand={handleCommand}
									onSubmitDraft={async () => undefined}
									hideHeader
								/>
							</>
						) : preset === "docked" ? (
							<DockedThreadPreview />
						) : (
							<>
								<WorkspaceTopStrip
									domain="agents"
									majorMode={majorMode}
									onSelectMajorMode={(entry) => entry !== "documents" && setMajorMode(entry)}
									title={scenario.title}
									statusBadge={<AgentStatusBadge agent={agentWithRequests} runState={agentWithRequests.runState} />}
									place={{
										label: scenario.placeLabel,
										detail: "",
										title: `${scenario.checkout.path}: switch worktree`,
										onOpen: noop,
									}}
									onQuickOpen={noop}
									highlights={{
										open: highlightsOpen,
										onToggle: () => {
											setHighlightsOpen((open) => {
												const next = !open;
												setStudioState(next ? "inspector" : "idle");
												return next;
											});
										},
										hasActivity: scenario.hasInspectorActivity || designOrchView.summary.hasActivity,
										hasAlert: designOrchView.summary.hasAlert,
									}}
								/>

								<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
									<AgentThreadView
										key={`${preset}:${studioState === "model-benchmark" || studioState === "model-unmatched" ? studioState : "base"}`}
										node={scenario.nodeId}
										nodeName={scenario.nodeName}
										home={scenario.home}
										agent={agentWithRequests}
										thread={effectiveThread}
										connected={agentViewQuestionState !== "agent-view-offline"}
										attentionItems={botAttentionItems}
										lostAttention={botAttentionLost}
										onForgetAttention={forgetDemoAttention}
										clientRole="admin"
										providers={effectiveProviders}
										filePaths={CARREL_CHANGED_FILES.map((item) => item.path)}
										{...(scenario.changedFileItems ? { changedFileItems: scenario.changedFileItems } : {})}
										onSelectChangedFile={noop}
										highlightsOpen={highlightsOpen}
										onOpenHighlights={openInspector}
										onCloseHighlights={() => {
											setHighlightsOpen(false);
											if (studioState === "inspector") setStudioState("idle");
										}}
										onConnectProvider={noop}
										onAttach={noop}
										onDetach={noop}
										onCommand={handleCommand}
										onRespond={handleRespond}
										onStop={asyncNoop}
										onStopTask={handleStopTask}
										{...(scenario.telemetry ? { telemetry: scenario.telemetry } : {})}
										{...(agentWithRequests.serviceTier ? { serviceTier: agentWithRequests.serviceTier } : {})}
										onChangeServiceTier={(nextTier) => setModelOverride((prev) => ({ ...prev, serviceTier: nextTier }))}
										{...(scenario.chatrooms ? { chatrooms: scenario.chatrooms } : {})}
										onSelectChatroom={noop}
										hideHeader
									/>
								</div>
							</>
						)}
					</div>
				</WorkspaceFrame>
			</div>
		</div>
		</MessageDraftsContext.Provider>
	);
}
