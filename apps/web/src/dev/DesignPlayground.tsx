import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../components/ui";
import { PortalContainer } from "../components/ui-shadcn/portal";
import { applyThemePreference, type Theme } from "../lib/theme";
import { ActivityRail } from "../nodes/chrome/ActivityRail";
import { WorkspaceTopStrip } from "../nodes/chrome/Chrome";
import { WORKSPACE_ROOT } from "../nodes/chrome/tokens";
import { WorkspaceTooltips } from "../nodes/chrome/Tooltips";
import type { AgentThreadState, NodeView } from "../nodes/client";
import type {
	AgentCommand,
	AgentInfo,
	AgentThinkingLevel,
	Checkout,
	PendingAgentUIRequest,
	ServiceTier,
	SessionEntryRecord,
} from "../nodes/contract";
import { AgentRail, useInbox, type RailAgent } from "../nodes/workspace/AgentRail";
import { AgentThreadView } from "../nodes/workspace/AgentThreadView";
import type { HarnessChangedFileSummary } from "../nodes/workspace/ComposerDock";
import type { FloatingHighlightsChangedFile } from "../nodes/workspace/FloatingHighlightsCard";
import { summarizeSwarmBoard } from "../nodes/workspace/swarm-board";
import { MODEL_CATALOG_STORAGE_KEY, SEED_MODEL_CATALOG } from "../nodes/workspace/hud/modelCatalogClient";
import type { AgentChatroomSummary, AgentTelemetrySnapshot } from "../nodes/workspace/hud/types";
import type { MajorMode, ShellDomain } from "../nodes/workspace/majorMode";
import type { HarnessModelProvider } from "../nodes/workspace/modelPreferences";
import { placeKey, railNode } from "../nodes/workspace/places";
import { AgentStatusBadge } from "../nodes/workspace/status";

type StudioPreset = "messy" | "empty" | "dense";
type StudioState = "idle" | "model-unmatched" | "model-benchmark" | "telemetry" | "inspector";

const PRESETS: readonly { id: StudioPreset; label: string }[] = [
	{ id: "messy", label: "Messy (Carrel)" },
	{ id: "empty", label: "Empty" },
	{ id: "dense", label: "Dense (Live)" },
];

const STATES: readonly { id: StudioState; label: string }[] = [
	{ id: "idle", label: "Idle" },
	{ id: "model-unmatched", label: "Model (Unmatched)" },
	{ id: "model-benchmark", label: "Model (Benchmarks)" },
	{ id: "telemetry", label: "Telemetry" },
	{ id: "inspector", label: "Inspector" },
];

// Synchronously seed the L2 model catalog cache so `useModelCatalog()` reads fresh local catalog data
// without issuing `/api/v1/model-catalog` proxy requests when running Vite dev without a backend.
function primeLocalModelCatalog(): void {
	try {
		globalThis.localStorage?.setItem(
			MODEL_CATALOG_STORAGE_KEY,
			JSON.stringify({ cachedAt: Date.now(), catalog: SEED_MODEL_CATALOG }),
		);
	} catch {
		// Ignore restricted storage environments.
	}
}

primeLocalModelCatalog();

function parsePreset(raw: string | null): StudioPreset {
	if (raw === "empty" || raw === "dense" || raw === "messy") return raw;
	return "messy";
}

function parseTheme(raw: string | null): Theme {
	return raw === "dark" ? "dark" : "light";
}

function parseState(raw: string | null): StudioState {
	if (
		raw === "idle" ||
		raw === "model-unmatched" ||
		raw === "model-benchmark" ||
		raw === "telemetry" ||
		raw === "inspector"
	) {
		return raw;
	}
	return "idle";
}

const CUSTOM_GATEWAY_PROVIDERS: readonly HarnessModelProvider[] = [
	{
		providerId: "gateway",
		name: "Custom Gateway",
		configured: true,
		models: [
			{
				id: "grok47-500k",
				name: "Grok 4.7 @ 500k",
				reasoning: true,
				contextWindow: 500_000,
				cost: { input: 2.0, output: 6.0, cacheRead: 0.5 },
			},
			{
				id: "qwen3-coder-480b-a35b-instruct-fp8@cn-east",
				name: "Qwen3 Coder 480B @ 256k",
				reasoning: true,
				contextWindow: 256_000,
				cost: { input: 0.9, output: 3.6, cacheRead: 0.12 },
			},
			{
				id: "kimi-k2.5-thinking-preview-20260901",
				name: "Kimi K2.5 Thinking (256k)",
				reasoning: true,
				contextWindow: 256_000,
				cost: { input: 1.2, output: 4.8, cacheRead: 0.15 },
			},
			{
				id: "minimax-m3-highspeed-enterprise-v2",
				name: "MiniMax M3 Highspeed @ 1M",
				reasoning: true,
				contextWindow: 1_000_000,
				cost: { input: 0.4, output: 1.6, cacheRead: 0.04 },
			},
			{
				id: "mistral-devstral-2509-local-vllm",
				name: "Devstral 2509 (128k)",
				reasoning: false,
				contextWindow: 128_000,
			},
		],
	},
	{
		providerId: "ollama",
		name: "Ollama Local",
		configured: true,
		models: [
			{
				id: "llama3.3-70b-instruct-q4_k_m",
				name: "Llama 3.3 70B Q4",
				reasoning: false,
				contextWindow: 128_000,
			},
			{
				id: "deepseek-r1-distill-qwen-32b-mlx",
				name: "DeepSeek R1 Distill 32B",
				reasoning: true,
				contextWindow: 128_000,
			},
		],
	},
];

const FRONTIER_PROVIDERS: readonly HarnessModelProvider[] = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [
			{ id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: true, contextWindow: 1_000_000 },
			{ id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, contextWindow: 1_000_000 },
			{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, contextWindow: 1_000_000 },
		],
	},
	{
		providerId: "openai",
		name: "OpenAI",
		configured: true,
		models: [
			{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000 },
			{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", reasoning: true, contextWindow: 1_050_000 },
		],
	},
	{
		providerId: "google",
		name: "Google",
		configured: true,
		models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, contextWindow: 1_000_000 }],
	},
	{
		providerId: "zai",
		name: "Z.ai",
		configured: true,
		models: [{ id: "glm-5.4", name: "GLM-5.4", reasoning: true, contextWindow: 1_000_000 }],
	},
	{
		providerId: "deepseek",
		name: "DeepSeek",
		configured: true,
		models: [{ id: "deepseek-flash", name: "DeepSeek V4.1 Flash", reasoning: true, contextWindow: 1_000_000 }],
	},
];

const BASE_TIME = 1_796_649_300_000;

function makeCarrelChangedFiles(): FloatingHighlightsChangedFile[] {
	const head: FloatingHighlightsChangedFile[] = [
		{ path: "SKILL.md", insertions: 18, deletions: 4 },
		{ path: "i18n.resources.json", insertions: 64, deletions: 12 },
		{ path: "vscode-known-variables.json", insertions: 22, deletions: 8 },
		{ path: "eslint.config.js", insertions: 9, deletions: 3 },
		{ path: "product.json", insertions: 14, deletions: 6 },
		{ path: "package.json", insertions: 5, deletions: 2 },
		{ path: "src/vs/workbench/browser/layout.ts", insertions: 48, deletions: 21 },
		{ path: "src/vs/workbench/browser/parts/titlebar/titlebarPart.ts", insertions: 31, deletions: 15 },
		{ path: "src/vs/workbench/browser/parts/activitybar/activitybarPart.ts", insertions: 19, deletions: 9 },
		{ path: "src/vs/workbench/browser/parts/sidebar/sidebarPart.ts", insertions: 12, deletions: 4 },
	];
	const items = [...head];
	for (let idx = head.length; idx < 59; idx += 1) {
		items.push({
			path: `src/vs/workbench/contrib/carrel/panel-${String(idx - head.length + 1).padStart(2, "0")}.ts`,
			insertions: 4 + (idx % 7),
			deletions: 1 + (idx % 4),
		});
	}
	return items;
}

const CARREL_CHANGED_FILES = makeCarrelChangedFiles();

const DENSE_CHANGED_FILES: FloatingHighlightsChangedFile[] = [
	{ path: "apps/web/src/styles.css", insertions: 93, deletions: 24 },
	{ path: "apps/web/src/nodes/chrome/Chrome.tsx", insertions: 38, deletions: 17 },
	{ path: "apps/web/src/nodes/workspace/ComposerDock.tsx", insertions: 184, deletions: 210 },
	{ path: "apps/web/src/nodes/workspace/FloatingHighlightsCard.tsx", insertions: 142, deletions: 288 },
	{ path: "apps/web/src/nodes/workspace/ModelPickerPopover.tsx", insertions: 216, deletions: 175 },
	{ path: "apps/web/src/nodes/workspace/hud/HudBezel.tsx", insertions: 248, deletions: 302 },
	{ path: "apps/web/src/nodes/workspace/useStickyScroll.ts", insertions: 54, deletions: 22 },
	{ path: "apps/web/src/nodes/workspace/ConversationsView.tsx", insertions: 12, deletions: 8 },
	{ path: "tests/design-system-gate.test.ts", insertions: 137, deletions: 0 },
];

const MESSY_ENTRIES: SessionEntryRecord[] = [
	{
		id: "m-1",
		type: "message",
		parentId: null,
		timestamp: new Date(BASE_TIME - 180_000).toISOString(),
		message: { role: "user", content: [{ type: "text", text: "hello?" }] },
	},
	{
		id: "m-2",
		type: "message",
		parentId: "m-1",
		timestamp: new Date(BASE_TIME - 175_000).toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "Hello. What do you want to work on in Carrel?" }],
		},
	},
	{
		id: "m-3",
		type: "message",
		parentId: "m-2",
		timestamp: new Date(BASE_TIME - 120_000).toISOString(),
		message: { role: "user", content: [{ type: "text", text: "summarize this project?" }] },
	},
	{
		id: "m-4",
		type: "message",
		parentId: "m-3",
		timestamp: new Date(BASE_TIME - 117_000).toISOString(),
		message: {
			role: "assistant",
			content: [
				{
					type: "thinking",
					thinking:
						"Checking README.md and package.json directly so the project overview, Jujutsu branch stack, and upstream version match the checkout instead of relying on stale notes.",
				},
				{
					type: "text",
					text: "I'll pull the project description and current version so the summary matches the repo, not just the standing notes.",
				},
			],
		},
	},
	{
		id: "m-5",
		type: "message",
		parentId: "m-4",
		timestamp: new Date(BASE_TIME - 114_000).toISOString(),
		message: {
			role: "assistant",
			content: [
				{
					type: "thinking",
					thinking: "Reading README.md and package.json in parallel to confirm fork scope and upstream release number.",
				},
				{ type: "toolCall", id: "tc-readme", name: "read", arguments: { path: "README.md" } },
				{ type: "toolCall", id: "tc-pkg", name: "read", arguments: { path: "package.json" } },
			],
		},
	},
	{
		id: "m-6",
		type: "message",
		parentId: "m-5",
		timestamp: new Date(BASE_TIME - 113_991).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "tc-readme",
			toolName: "read",
			durationMs: 9,
			content: [{ type: "text", text: "# Carrel\nSlim, AI-free desktop code editor forked from Microsoft Code - OSS." }],
		},
	},
	{
		id: "m-7",
		type: "message",
		parentId: "m-6",
		timestamp: new Date(BASE_TIME - 113_984).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "tc-pkg",
			toolName: "read",
			durationMs: 7,
			content: [{ type: "text", text: '{ "name": "code-oss-dev", "version": "1.149.0" }' }],
		},
	},
	{
		id: "m-8",
		type: "message",
		parentId: "m-7",
		timestamp: new Date(BASE_TIME - 108_000).toISOString(),
		message: {
			role: "assistant",
			content: [
				{
					type: "text",
					text: [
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
						"本地化状态：中文界面（简体 / 繁體）与 CJK 字体回退已同步至 `i18n.resources.json`，在 macOS 与 Linux 桌面端均保持清晰字重与行高。",
					].join("\n"),
				},
			],
		},
	},
];

const MESSY_TELEMETRY: AgentTelemetrySnapshot = {
	tokensPerSec: 67,
	sparkline: [44, 52, 59, 63, 61, 70, 68, 67],
	ttftMs: 2990,
	contextBreakdown: {
		system: 8200,
		cacheRead: 7800,
		input: 1900,
		thinking: 1600,
		output: 900,
		window: 500_000,
		systemPrompt: 3400,
		toolDefinitions: 4800,
		userMessages: 1100,
		assistantText: 1900,
		toolCalls: 800,
		toolResults: 6800,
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
	chatrooms: [
		{
			room: "proj-carrel",
			unread: 0,
			peerCount: 1,
			lastSender: "carrel-sync",
			lastPreview: "Upstream 1.149.0 rebase check ready",
			lastAt: BASE_TIME - 420_000,
		},
	],
};

const DENSE_ENTRIES: SessionEntryRecord[] = [
	{
		id: "d-1",
		type: "message",
		parentId: null,
		timestamp: new Date(BASE_TIME - 240_000).toISOString(),
		message: {
			role: "user",
			content: [
				{
					type: "text",
					text: "Audit the Graphite surface tokens, collapse the resting composer HUD, and verify zero double-border shadow rings.",
				},
			],
		},
	},
	{
		id: "d-2",
		type: "message",
		parentId: "d-1",
		timestamp: new Date(BASE_TIME - 210_000).toISOString(),
		message: {
			role: "assistant",
			content: [
				{
					type: "thinking",
					thinking:
						"Scanning styles.css and workspace.css for shadow rings, then checking ComposerDock and FloatingHighlightsCard for redundant surfaces.",
				},
				{ type: "toolCall", id: "d-tc-1", name: "grep", arguments: { pattern: "0 0 0 1px", path: "apps/web/src" } },
				{ type: "toolCall", id: "d-tc-2", name: "read", arguments: { path: "apps/web/src/styles.css" } },
				{
					type: "toolCall",
					id: "d-tc-3",
					name: "edit",
					arguments: {
						path: "apps/web/src/styles.css",
						oldText: "--shadow-composer: 0 0 0 1px rgb(0 0 0 / 0.1);",
						newText: "--shadow-composer: 0 4px 16px -4px rgb(28 27 25 / 0.06);",
					},
				},
			],
		},
	},
	{
		id: "d-3",
		type: "message",
		parentId: "d-2",
		timestamp: new Date(BASE_TIME - 209_940).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "d-tc-1",
			toolName: "grep",
			durationMs: 24,
			content: [{ type: "text", text: "0 matches remaining after token cleanup." }],
		},
	},
	{
		id: "d-4",
		type: "message",
		parentId: "d-3",
		timestamp: new Date(BASE_TIME - 209_910).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "d-tc-2",
			toolName: "read",
			durationMs: 12,
			content: [{ type: "text", text: "Verified .surface-composer, .surface-popover, and .surface-inspector tokens." }],
		},
	},
	{
		id: "d-5",
		type: "message",
		parentId: "d-4",
		timestamp: new Date(BASE_TIME - 209_880).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "d-tc-3",
			toolName: "edit",
			durationMs: 18,
			content: [{ type: "text", text: "Updated apps/web/src/styles.css (+1 -1)" }],
		},
	},
	{
		id: "d-6",
		type: "message",
		parentId: "d-5",
		timestamp: new Date(BASE_TIME - 180_000).toISOString(),
		message: {
			role: "assistant",
			content: [
				{
					type: "text",
					text: "Separated shadow elevation from single-layer `1px` borders across `styles.css` and `workspace.css`, promoted `.surface-composer` / `.surface-popover` / `.surface-inspector`, and wired the ratchet gate in `tests/design-system-gate.test.ts`.",
				},
			],
		},
	},
];

const DENSE_TELEMETRY: AgentTelemetrySnapshot = {
	tokensPerSec: 184,
	sparkline: [120, 146, 162, 174, 169, 181, 188, 184],
	ttftMs: 720,
	contextBreakdown: {
		system: 18_400,
		cacheRead: 242_000,
		input: 38_600,
		thinking: 29_400,
		output: 14_600,
		window: 1_000_000,
		systemPrompt: 6_200,
		toolDefinitions: 12_200,
		userMessages: 14_800,
		assistantText: 34_200,
		toolCalls: 18_600,
		toolResults: 227_600,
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
		{
			room: "ws-graphite",
			unread: 2,
			peerCount: 3,
			lastSender: "token-verifier",
			lastPreview: "All 8 core files pass design-system-gate",
			lastAt: BASE_TIME - 90_000,
			isRep: true,
		},
		{
			room: "proj-pika",
			unread: 0,
			peerCount: 2,
			lastSender: "visual-critic",
			lastPreview: "Checking narrow 1100px viewport spacing",
			lastAt: BASE_TIME - 310_000,
		},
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
	changedFiles?: HarnessChangedFileSummary;
	changedFileItems?: readonly FloatingHighlightsChangedFile[];
	chatrooms?: readonly AgentChatroomSummary[];
	hasInspectorActivity: boolean;
}

function buildScenario(preset: StudioPreset): PresetScenario {
	if (preset === "empty") {
		const checkout: Checkout = {
			id: "chk-pika",
			project: "pika",
			name: "pika",
			path: "/Users/minhuw/Code/pika",
			kind: "git",
			repository: "pika",
			source: "configured",
			settings: {},
			worktrees: [{ path: "/Users/minhuw/Code/pika", branch: "main", head: "5b0ffe9", isMain: true, prunable: false, locked: false, detached: false }],
		};
		const agent: AgentInfo = {
			agentId: "ag-empty-1",
			sessionId: "sess-empty-1",
			rootSessionId: "sess-empty-1",
			cwd: "/Users/minhuw/Code/pika",
			name: "pika",
			runState: "hibernated",
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			pendingRequests: [],
			createdAt: BASE_TIME - 600_000,
			updatedAt: BASE_TIME - 600_000,
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			thinking: "medium",
			serviceTier: "standard",
			checkoutId: checkout.id,
			worktreePath: checkout.path,
			sessionModes: ["interactive"],
			projectName: "pika",
			projectRoot: checkout.path,
		};
		const thread: AgentThreadState = {
			agentId: agent.agentId,
			attached: true,
			generation: 1,
			sessionId: agent.sessionId,
			leafId: null,
			entries: [],
			hasMoreBefore: false,
			resync: false,
			runState: "hibernated",
			streamingMessages: [],
			bashExecutions: [],
			herderRuns: {},
			processes: [],
			loadedEntries: {},
			notices: [],
		};
		return {
			nodeId: "mac-studio",
			nodeName: "mac-studio",
			home: "/Users/minhuw",
			title: "pika",
			placeLabel: "main",
			placeDetail: "pika",
			checkout,
			agent,
			siblingAgents: [],
			thread,
			providers: FRONTIER_PROVIDERS,
			hasInspectorActivity: false,
		};
	}

	if (preset === "dense") {
		const checkout: Checkout = {
			id: "chk-pika",
			project: "pika",
			name: "pika",
			path: "/Users/minhuw/Code/pika",
			kind: "git",
			repository: "pika",
			source: "configured",
			settings: {},
			worktrees: [{ path: "/Users/minhuw/Code/pika", branch: "feat/graphite-v2", head: "8fe08da", isMain: true, prunable: false, locked: false, detached: false }],
		};
		const agent: AgentInfo = {
			agentId: "ag-dense-1",
			sessionId: "sess-dense-1",
			rootSessionId: "sess-dense-1",
			cwd: "/Users/minhuw/Code/pika",
			name: "graphite-redesign",
			runState: "waiting_approval",
			archived: false,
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
			checkoutId: checkout.id,
			worktreePath: checkout.path,
			contextUsage: { tokens: 343_000, contextWindow: 1_000_000, percent: 34 },
			telemetry: DENSE_TELEMETRY,
			sessionModes: ["interactive", "swarm"],
			projectName: "pika",
			projectRoot: checkout.path,
			activeDescendants: 2,
		};
		const sibling: AgentInfo = {
			agentId: "ag-dense-2",
			sessionId: "sess-dense-2",
			rootSessionId: "sess-dense-2",
			cwd: "/Users/minhuw/Code/pika",
			name: "visual-regression-audit",
			runState: "idle",
			archived: false,
			pinned: false,
			generation: 2,
			leafId: null,
			pendingRequests: [],
			createdAt: BASE_TIME - 900_000,
			updatedAt: BASE_TIME - 120_000,
			provider: "openai",
			model: "gpt-6.2-astra",
			thinking: "medium",
			checkoutId: checkout.id,
			worktreePath: checkout.path,
			projectName: "pika",
			projectRoot: checkout.path,
		};
		const thread: AgentThreadState = {
			agentId: agent.agentId,
			attached: true,
			generation: 4,
			sessionId: agent.sessionId,
			leafId: "d-6",
			entries: DENSE_ENTRIES,
			hasMoreBefore: false,
			resync: false,
			runState: "waiting_approval",
			streamingMessages: [
				{
					messageId: "stream-live-1",
					contentIndex: 0,
					kind: "text_delta",
					thinking: "Cross-checking dark-mode contrast ratios on .surface-composer and .surface-popover before capturing screenshots.",
					text: "Verifying dark-theme ink contrast (`#f0efe9` on `#171715`) and responsive single-column popover clamping at `1100×760`…",
				},
			],
			bashExecutions: [],
			subagentsTelemetry: {
				agents: [
					{ id: "sub-1", name: "design-auditor", state: "running", role: "contrast & type scale" },
					{ id: "sub-2", name: "token-verifier", state: "done", role: "css shadow audit" },
				],
			},
			herderRuns: {
				"run-graphite": {
					runId: "run-graphite",
					title: "Graphite Flat Compact Polish",
					status: "running",
					steps: [
						{ stepId: "s1", title: "Surface tokens & shadows", status: "completed" },
						{ stepId: "s2", title: "Composer & adaptive picker", status: "completed" },
						{ stepId: "s3", title: "Playwright visual verify", status: "running" },
					],
				},
			},
			processes: [
				{ id: "proc-1", name: "vite dev --port 5173", status: "running", pid: 48210 },
			],
			swarmBoard: {
				version: 1,
				sessionId: agent.sessionId,
				updatedAt: BASE_TIME - 18_000,
				cards: [
					{
						id: "c1",
						title: "Verify dark-theme shadow separation across popovers",
						status: "blocked",
						agent: "design-auditor",
						note: "Waiting for approval on .surface-popover 1px border token",
						updatedAt: BASE_TIME - 18_000,
					},
					{
						id: "c2",
						title: "Align ComposerDock vertical rhythm and Swarm chip",
						status: "doing",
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
						agent: "token-verifier",
						updatedAt: BASE_TIME - 180_000,
					},
				],
			},
			loadedEntries: {},
			notices: [],
		};
		return {
			nodeId: "mac-studio",
			nodeName: "mac-studio",
			home: "/Users/minhuw",
			title: "graphite-redesign",
			placeLabel: "feat/graphite-v2",
			placeDetail: "pika",
			checkout,
			agent,
			siblingAgents: [sibling],
			thread,
			providers: FRONTIER_PROVIDERS,
			telemetry: DENSE_TELEMETRY,
			changedFiles: { count: DENSE_CHANGED_FILES.length, added: 988, removed: 749 },
			changedFileItems: DENSE_CHANGED_FILES,
			chatrooms: DENSE_TELEMETRY.chatrooms,
			hasInspectorActivity: true,
		};
	}

	// Default: `messy` — faithfully reproduces the user's real Carrel scenario.
	const checkout: Checkout = {
		id: "chk-carrel",
		project: "carrel",
		name: "carrel",
		path: "/Users/minhuw/Code/carrel",
		kind: "git",
		repository: "carrel",
		source: "configured",
		settings: {},
		worktrees: [{ path: "/Users/minhuw/Code/carrel", branch: "79c8869", head: "79c8869", isMain: true, prunable: false, locked: false, detached: true }],
	};
	const agent: AgentInfo = {
		agentId: "ag-carrel-1",
		sessionId: "sess-carrel-1",
		rootSessionId: "sess-carrel-1",
		cwd: "/Users/minhuw/Code/carrel",
		name: "carrel",
		runState: "hibernated",
		archived: false,
		pinned: false,
		generation: 2,
		leafId: "m-8",
		pendingRequests: [],
		createdAt: BASE_TIME - 600_000,
		updatedAt: BASE_TIME - 108_000,
		provider: "gateway",
		model: "grok47-500k",
		thinking: "high",
		serviceTier: "standard",
		checkoutId: checkout.id,
		worktreePath: checkout.path,
		contextUsage: { tokens: 20_400, contextWindow: 500_000, percent: 4 },
		telemetry: MESSY_TELEMETRY,
		sessionModes: ["interactive"],
		projectName: "carrel",
		projectRoot: checkout.path,
	};
	const sibling: AgentInfo = {
		agentId: "ag-carrel-2",
		sessionId: "sess-carrel-2",
		rootSessionId: "sess-carrel-2",
		cwd: "/Users/minhuw/Code/carrel",
		name: "upstream-1.149-rebase",
		runState: "hibernated",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		createdAt: BASE_TIME - 3_600_000,
		updatedAt: BASE_TIME - 2_400_000,
		provider: "gateway",
		model: "qwen3-coder-480b-a35b-instruct-fp8@cn-east",
		thinking: "medium",
		checkoutId: checkout.id,
		worktreePath: checkout.path,
		projectName: "carrel",
		projectRoot: checkout.path,
	};
	const thread: AgentThreadState = {
		agentId: agent.agentId,
		attached: true,
		generation: 2,
		sessionId: agent.sessionId,
		leafId: "m-8",
		entries: MESSY_ENTRIES,
		hasMoreBefore: false,
		resync: false,
		runState: "hibernated",
		streamingMessages: [],
		bashExecutions: [],
		herderRuns: {},
		processes: [],
		loadedEntries: {},
		notices: [],
	};
	return {
		nodeId: "mac-studio",
		nodeName: "mac-studio",
		home: "/Users/minhuw",
		title: "carrel",
		placeLabel: "79c8869",
		placeDetail: "carrel",
		checkout,
		agent,
		siblingAgents: [sibling],
		thread,
		providers: CUSTOM_GATEWAY_PROVIDERS,
		telemetry: MESSY_TELEMETRY,
		changedFiles: { count: CARREL_CHANGED_FILES.length },
		changedFileItems: CARREL_CHANGED_FILES,
		chatrooms: MESSY_TELEMETRY.chatrooms,
		hasInspectorActivity: false,
	};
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
			preset: parsePreset(params.get("preset")),
			theme: parseTheme(params.get("theme")),
			state: parseState(params.get("state")),
			showControls: params.get("controls") !== "0",
		};
	}, []);

	const [preset, setPreset] = useState<StudioPreset>(initialParams.preset);
	const [theme, setTheme] = useState<Theme>(initialParams.theme);
	const [studioState, setStudioState] = useState<StudioState>(initialParams.state);
	const [domain, setDomain] = useState<ShellDomain>("agents");
	const [majorMode, setMajorMode] = useState<MajorMode>("agent");
	const [sidebarOpen, setSidebarOpen] = useState(true);
	const [highlightsOpen, setHighlightsOpen] = useState(initialParams.state === "inspector");
	const [hoveringRail, setHoveringRail] = useState(false);
	const [modelOverride, setModelOverride] = useState<{
		provider?: string;
		model?: string;
		thinking?: AgentThinkingLevel;
		serviceTier?: ServiceTier;
	}>({});
	const [readyState, setReadyState] = useState<string | null>(null);
	const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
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
		window.history.replaceState(null, "", `${url.pathname}?${url.searchParams.toString()}`);
	}, [preset, studioState, theme]);

	const scenario = useMemo(() => buildScenario(preset), [preset]);

	// Ensure deterministic providers/active model when jumping directly into benchmark/unmatched states.
	const effectiveProviders = useMemo(() => {
		if (studioState === "model-unmatched" && preset !== "messy") return CUSTOM_GATEWAY_PROVIDERS;
		if (studioState === "model-benchmark" && preset === "messy") return FRONTIER_PROVIDERS;
		return scenario.providers;
	}, [preset, scenario.providers, studioState]);

	const activeAgent = useMemo<AgentInfo>(() => {
		const fallbackProvider =
			studioState === "model-unmatched" && preset !== "messy"
				? "gateway"
				: studioState === "model-benchmark" && preset === "messy"
					? "anthropic"
					: scenario.agent.provider;
		const fallbackModel =
			studioState === "model-unmatched" && preset !== "messy"
				? "grok47-500k"
				: studioState === "model-benchmark" && preset === "messy"
					? "claude-fable-5-2"
					: scenario.agent.model;
		return {
			...scenario.agent,
			provider: modelOverride.provider ?? fallbackProvider,
			model: modelOverride.model ?? fallbackModel,
			thinking: modelOverride.thinking ?? scenario.agent.thinking,
			serviceTier: modelOverride.serviceTier ?? scenario.agent.serviceTier,
		};
	}, [modelOverride, preset, scenario.agent, studioState]);

	const [pendingRequests, setPendingRequests] = useState<PendingAgentUIRequest[]>(scenario.agent.pendingRequests);
	const [swarmOverride, setSwarmOverride] = useState<boolean | undefined>(undefined);
	const [swarmBoardOverride, setSwarmBoardOverride] = useState<Record<string, unknown> | undefined>(undefined);
	useEffect(() => {
		setPendingRequests(scenario.agent.pendingRequests);
		setSwarmOverride(undefined);
		setSwarmBoardOverride(undefined);
	}, [scenario.agent.pendingRequests, scenario.thread.swarmBoard]);

	const agentWithRequests = useMemo<AgentInfo>(() => {
		const baseModes = activeAgent.sessionModes ?? [];
		const nextModes =
			swarmOverride === undefined
				? baseModes
				: swarmOverride
					? baseModes.includes("swarm")
						? baseModes
						: [...baseModes, "swarm"]
					: baseModes.filter((m) => m !== "swarm");
		return { ...activeAgent, sessionModes: nextModes, pendingRequests };
	}, [activeAgent, pendingRequests, swarmOverride]);

	const effectiveThread = useMemo<AgentThreadState>(
		() => (swarmBoardOverride !== undefined ? { ...scenario.thread, swarmBoard: swarmBoardOverride } : scenario.thread),
		[scenario.thread, swarmBoardOverride],
	);
	const designSwarmSummary = useMemo(() => summarizeSwarmBoard(effectiveThread.swarmBoard), [effectiveThread.swarmBoard]);

	// Sync inspector state & deterministically open the requested popover when `studioState` changes.
	useEffect(() => {
		setHighlightsOpen(studioState === "inspector");
		setReadyState(null);

		if (studioState === "idle" || studioState === "inspector") {
			const raf = requestAnimationFrame(() => {
				setReadyState(`${preset}:${theme}:${studioState}`);
			});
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
				const alreadyOpen = stage.querySelector<HTMLElement>("[data-hud-telemetry-popover][data-open='true']");
				if (alreadyOpen) {
					setReadyState(`${preset}:${theme}:${studioState}`);
					return;
				}
				const trigger = stage.querySelector<HTMLButtonElement>("[data-hud-telemetry-trigger]");
				if (trigger) {
					trigger.click();
				}
			} else if (studioState === "model-unmatched" || studioState === "model-benchmark") {
				const expectedLayout = studioState === "model-benchmark" ? "split" : "single";
				const panel = document.querySelector<HTMLElement>("[data-model-intelligence-panel]");
				if (panel && panel.dataset.pickerLayout === expectedLayout) {
					setReadyState(`${preset}:${theme}:${studioState}`);
					return;
				}
				const trigger = stage.querySelector<HTMLButtonElement>("[data-model-picker-trigger]");
				if (trigger && !document.querySelector("[data-model-picker-popover]")) {
					trigger.click();
				}
			}

			if (attempts < 12) {
				attempts += 1;
				timer = setTimeout(openTargetPopover, 50);
			} else {
				setReadyState(`${preset}:${theme}:${studioState}`);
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
	}, [preset, studioState, theme]);

	const place = useMemo(
		() => placeKey(scenario.checkout.id, scenario.checkout.path),
		[scenario.checkout.id, scenario.checkout.path],
	);

	const builtRailNode = useMemo(
		() =>
			railNode(scenario.nodeId, [scenario.checkout], {
				keyOf: () => `repo:${scenario.checkout.name}`,
				rows: new Map(),
			}),
		[scenario.checkout, scenario.nodeId],
	);

	const nodeViews = useMemo<readonly NodeView[]>(() => {
		const allAgents = [agentWithRequests, ...scenario.siblingAgents];
		return [
			{
				info: {
					id: scenario.nodeId,
					name: scenario.nodeName,
					online: true,
				},
				link: {
					kind: "ready",
					home: scenario.home,
					capabilities: ["agent", "agent.atomic_config", "conversation"],
				} as unknown as NodeView["link"],
				terminals: [],
				listed: true,
				agents: allAgents,
				agentsListed: true,
				checkouts: [scenario.checkout],
				epoch: 1,
			},
		];
	}, [agentWithRequests, scenario.checkout, scenario.home, scenario.nodeId, scenario.nodeName, scenario.siblingAgents]);

	const railAgentsList = useMemo<RailAgent[]>(() => {
		const node = nodeViews[0]!;
		return [agentWithRequests, ...scenario.siblingAgents].map((item) => ({
			key: `${scenario.nodeId}\nagent:${item.agentId}`,
			node,
			agent: item,
			place,
			where: `${scenario.placeLabel} · ${scenario.checkout.name}`,
		}));
	}, [agentWithRequests, nodeViews, place, scenario.checkout.name, scenario.nodeId, scenario.placeLabel, scenario.siblingAgents]);

	const railAgentsMap = useMemo(() => new Map(railAgentsList.map((item) => [item.key, item])), [railAgentsList]);
	const selectedKey = railAgentsList[0]?.key;
	const inbox = useInbox(railAgentsList, selectedKey, hoveringRail);

	const handleCommand = useCallback(async (_agentId: string, command: AgentCommand) => {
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
		} else if (command.type === "prompt") {
			const trimmed = command.message.trim();
			if (trimmed === "/swarm on") {
				setSwarmOverride(true);
			} else if (trimmed === "/swarm off") {
				setSwarmOverride(false);
			} else if (trimmed === "/swarm board clear") {
				const currentBoard = (swarmBoardOverride ?? scenario.thread.swarmBoard) as { cards?: Array<{ status?: string }> } | undefined;
				if (currentBoard && Array.isArray(currentBoard.cards)) {
					setSwarmBoardOverride({
						...currentBoard,
						updatedAt: Date.now(),
						cards: currentBoard.cards.filter((c) => c.status !== "done" && c.status !== "failed" && c.status !== "dropped"),
					});
				}
			}
		}
	}, [scenario.thread.swarmBoard, swarmBoardOverride]);

	const handleRespond = useCallback(async (_agentId: string, requestId: string) => {
		setPendingRequests((prev) => prev.filter((item) => item.id !== requestId));
	}, []);

	const handleSelectPreset = (next: StudioPreset) => {
		setModelOverride({});
		setPreset(next);
	};

	const handleSelectState = (next: StudioState) => {
		setModelOverride({});
		if (next === "model-benchmark" && preset === "messy") {
			setPreset("dense");
		} else if (next === "model-unmatched" && preset !== "messy") {
			setPreset("messy");
		}
		setStudioState(next);
	};

	const isReady = readyState === `${preset}:${theme}:${studioState}`;

	return (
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
					className="flex h-8 shrink-0 items-center justify-between gap-3 border-b border-line bg-sidebar px-3 font-sans text-[11px] select-none"
					data-design-controls=""
				>
					<div className="flex min-w-0 items-center gap-2">
						<span className="font-mono font-medium tracking-[-0.01em] text-muted">/__design</span>
						<span className="h-3 w-px bg-line-strong" aria-hidden="true" />
						<div className="flex items-center gap-0.5" role="group" aria-label="Preset">
							{PRESETS.map((item) => (
								<button
									key={item.id}
									type="button"
									onClick={() => handleSelectPreset(item.id)}
									aria-pressed={preset === item.id}
									data-studio-preset={item.id}
									className={cx(
										"inline-flex h-6 items-center rounded-[6px] px-2 text-[11px] transition-colors",
										preset === item.id ? "bg-hover font-medium text-ink" : "text-subtle hover:bg-hover hover:text-ink",
									)}
								>
									{item.label}
								</button>
							))}
						</div>
						<span className="h-3 w-px bg-line-strong" aria-hidden="true" />
						<div className="flex items-center gap-0.5" role="group" aria-label="Visual state">
							{STATES.map((item) => (
								<button
									key={item.id}
									type="button"
									onClick={() => handleSelectState(item.id)}
									aria-pressed={studioState === item.id}
									data-studio-state={item.id}
									className={cx(
										"inline-flex h-6 items-center rounded-[6px] px-2 text-[11px] transition-colors",
										studioState === item.id ? "bg-hover font-medium text-ink" : "text-subtle hover:bg-hover hover:text-ink",
									)}
								>
									{item.label}
								</button>
							))}
						</div>
					</div>

					<div className="flex shrink-0 items-center gap-1">
						<button
							type="button"
							onClick={() => setTheme((cur) => (cur === "dark" ? "light" : "dark"))}
							data-studio-theme-toggle=""
							className="inline-flex h-6 items-center rounded-[6px] px-2 font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
						>
							{theme === "dark" ? "Dark" : "Light"}
						</button>
					</div>
				</div>
			)}

			<div
				ref={setRootEl}
				className="ws-shell relative flex min-h-0 flex-1 overflow-hidden"
				data-nodes-page=""
				{...WORKSPACE_ROOT}
			>
				<PortalContainer.Provider value={rootEl}>
					<ActivityRail
						domain={domain}
						onSelectDomain={setDomain}
						socket="open"
						online={1}
						nodes={1}
						working={preset === "dense" ? 1 : 0}
						needs={pendingRequests.length}
						onlineSessions={2}
						unreadChatrooms={preset === "dense"}
						nodeItems={[{ id: scenario.nodeId, name: scenario.nodeName, detail: "local", online: true }]}
						theme={theme}
						onTheme={() => setTheme((cur) => (cur === "dark" ? "light" : "dark"))}
					/>

					{sidebarOpen && (
						<aside
							className="flex w-[240px] min-w-[200px] shrink-0 flex-col bg-[var(--ws-shell,var(--color-sidebar))]"
							aria-label="Agents"
						>
							<AgentRail
								nodes={nodeViews}
								agents={railAgentsMap}
								inbox={inbox}
								{...(selectedKey ? { selected: selectedKey } : {})}
								currentNode={scenario.nodeId}
								currentPlace={place}
								railNodeOf={() => builtRailNode}
								homeOf={() => scenario.home}
								onHover={setHoveringRail}
								onAgent={() => {}}
								onNode={() => {}}
								onPlace={() => {}}
								canClosePane={() => false}
								onClosePane={() => {}}
								onKill={() => {}}
								onNewThread={() => {}}
								canNewThread
								activeFleetCount={2}
								onOpenActiveFleet={() => {}}
								onCollapse={() => setSidebarOpen(false)}
							/>
						</aside>
					)}

					<div
						ref={stageRef}
						className={cx(
							"ws-inset-sheet flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
							sidebarOpen && "border-l border-[var(--ws-line,var(--color-line))]",
						)}
					>
						<WorkspaceTopStrip
							domain="agents"
							majorMode={majorMode}
							onSelectMajorMode={setMajorMode}
							sidebarOpen={sidebarOpen}
							onToggleSidebar={() => setSidebarOpen((open) => !open)}
							title={scenario.title}
							statusBadge={<AgentStatusBadge agent={agentWithRequests} runState={agentWithRequests.runState} />}
							place={{
								label: scenario.placeLabel,
								detail: scenario.placeDetail,
								title: `${scenario.checkout.path}: switch worktree`,
								onOpen: () => {},
							}}
							onQuickOpen={() => {}}
							highlights={{
								open: highlightsOpen,
								onToggle: () => {
									setHighlightsOpen((open) => {
										const next = !open;
										setStudioState(next ? "inspector" : "idle");
										return next;
									});
								},
								hasActivity: scenario.hasInspectorActivity || designSwarmSummary.active > 0,
								hasAlert: designSwarmSummary.blocked > 0,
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
								connected
								clientRole="admin"
								providers={effectiveProviders}
								filePaths={CARREL_CHANGED_FILES.map((item) => item.path)}
								{...(scenario.changedFiles ? { changedFiles: scenario.changedFiles } : {})}
								{...(scenario.changedFileItems ? { changedFileItems: scenario.changedFileItems } : {})}
								onSelectChangedFile={() => {}}
								highlightsOpen={highlightsOpen}
								onOpenHighlights={() => {
									setHighlightsOpen(true);
									setStudioState("inspector");
								}}
								onCloseHighlights={() => {
									setHighlightsOpen(false);
									if (studioState === "inspector") setStudioState("idle");
								}}
								onReviewChanges={() => {
									setHighlightsOpen(true);
									setStudioState("inspector");
								}}
								onConnectProvider={() => {}}
								onAttach={() => {}}
								onDetach={() => {}}
								onCommand={handleCommand}
								supportsAtomicConfig
								onRespond={handleRespond}
								onStop={async () => {}}
								{...(scenario.telemetry ? { telemetry: scenario.telemetry } : {})}
								{...(agentWithRequests.serviceTier ? { serviceTier: agentWithRequests.serviceTier } : {})}
								onChangeServiceTier={(nextTier) => {
									setModelOverride((prev) => ({ ...prev, serviceTier: nextTier }));
								}}
								{...(scenario.chatrooms ? { chatrooms: scenario.chatrooms } : {})}
								onSelectChatroom={() => {}}
								hideHeader
							/>
						</div>
					</div>
					<WorkspaceTooltips root={rootEl} />
				</PortalContainer.Provider>
			</div>
		</div>
	);
}
