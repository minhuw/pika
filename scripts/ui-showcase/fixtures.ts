/**
 * Rich, realistic bilingual fixture data for the Real-App 11-View Pika Lookbook (Pika LB).
 * Everything here is served ONLY by the local showcase harness; none of it ships in production bundles.
 */
import type {
	AttentionItem,
	Checkout,
	NodeDiagnosticsResult,
	NodeWorkerDiagnostic,
	OrchestrationStateSnapshot,
	TerminalInfo,
} from "../../apps/web/src/nodes/contract";
import type { AgentAttachEntry, AgentInfo } from "../../apps/web/src/nodes/contract";
import type { WorkspaceKeyItem, WorkspaceProjectRow } from "../../apps/web/src/lib/api";
import type { RelayEvent, RelayRoomMessage, RelayRoom, OnlineSession, WorkspaceSummary, LogicalProject } from "../../apps/web/src/lib/types";
import type { CloudConversationDetail, CloudMessageEntry } from "../../apps/web/src/lib/cloud";
import { buildDesignBotsFixture } from "../../apps/web/src/dev/designBotsFixtures";
import type { BotDetailData, BotViewRecord } from "../../apps/web/src/nodes/workspace/BotsView";

const MIN = 60_000;
const HOUR = 3_600_000;
const cid = (ch: string) => ch.repeat(32);

function checkout(
	letter: string,
	name: string,
	path: string,
	branch: string,
	extra: Partial<Checkout> & { worktrees?: Checkout["worktrees"] } = {},
): Checkout {
	const id = extra.id ?? cid(letter);
	const commonDir = `${path}/.git`;
	const main = {
		path,
		branch,
		head: "46f1b6ee5",
		isMain: true,
		prunable: false,
		locked: false,
		detached: false,
	};
	const extraWorktrees = (extra.worktrees ?? []).map((w) => ({ ...w, isMain: false }));
	const { worktrees: _ignored, ...rest } = extra;
	return {
		id,
		kind: "git",
		path,
		commonDir,
		repository: `https://github.com/pika-labs/${name}`,
		project: name,
		name,
		source: "configured",
		settings: {},
		worktrees: [main, ...extraWorktrees],
		...rest,
	};
}

export interface ShowcaseAgentThread {
	entries: AgentAttachEntry[];
	streaming?: { messageId: string; thinking?: string; text?: string };
	orchestrationState?: OrchestrationStateSnapshot;
	processes?: Record<string, unknown>[];
	processLogs?: Record<string, string>;
}

export interface ShowcaseNodeSpec {
	id: string;
	name: string;
	host: string;
	online: boolean;
	home: string;
	role: "admin" | "viewer";
	checkouts: Checkout[];
	terminals: TerminalInfo[];
	agents: AgentInfo[];
	diagnostics: NodeDiagnosticsResult;
	threads: Record<string, ShowcaseAgentThread>;
}

export interface ShowcaseData {
	nodes: ShowcaseNodeSpec[];
	workspaceKeys: (item: WorkspaceKeyItem) => string | null;
	workspaceProjects: WorkspaceProjectRow[];
	logicalProjects: LogicalProject[];
	workspaces: WorkspaceSummary[];
	attention: AttentionItem[];
	bots: BotDetailData<BotViewRecord>[];
	relayRooms: { room: RelayRoom; messages: RelayRoomMessage[] }[];
	relayEvents: RelayEvent[];
	online: OnlineSession[];
	cloud: { conversations: CloudConversationDetail[]; messages: Record<string, CloudMessageEntry[]> };
	settingsProviders: Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------------------
// Timeline helpers

export function buildShowcaseData(now = Date.now()): ShowcaseData {
	const iso = (ago: number) => new Date(now - ago).toISOString();

	// --- Node 1: MacBook Pro M4 Max (main host, 3 projects) --------------------------------------------
	const pikaMain = "/Users/minhu/Code/pika";
	const pikaWorktree = "/Users/minhu/Code/pika-worktrees/v012-ui";
	const paperPath = "/Users/minhu/Code/paper-icml";
	const infraPath = "/Users/minhu/Code/infra-edge";
	const pikaCheckout = checkout("a", "pika", pikaMain, "main", {
		worktrees: [
			{ path: pikaWorktree, branch: "minhuw/v012-ui-10views-harness", head: "46f1b6ee5", isMain: false, prunable: false, locked: false, detached: false },
		],
	});
	pikaCheckout.id = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
	const paperCheckout = checkout("b", "paper-icml", paperPath, "icml-2026-rebuttal");
	paperCheckout.id = "b2c3d4e5f60718293a4b5c6d7e8f90101";
	const infraCheckout = checkout("c", "infra-edge", infraPath, "feat/node-gc-sweep");
	infraCheckout.id = "c3d4e5f60718293a4b5c6d7e8f9010121";

	const richEntries: AgentAttachEntry[] = [
		entry("t1", null, iso(28 * MIN), {
			role: "user",
			content: [
				{
					type: "text",
					text: "Refactor the Workspace sidebar into a single calm column, move the floating highlights card into the inspector, and make sure the dark-mode contrast still passes. Use the real fixtures under `apps/web/tests/support` so the screenshot harness stays deterministic.",
				},
			],
		}),
		entry("t2", "t1", iso(27.4 * MIN), {
			role: "assistant",
			model: "claude-sonnet-5-5",
			durationMs: 12_400,
			ttftMs: 390,
			content: [
				{
					type: "thinking",
					thinking:
						"Inspecting the sidebar frame, the AgentRail grouping, and the composer dock. I want to keep one scrollable middle section, pin the fleet/settings row to the bottom, and check how the highlights card mounts at 1920×1080.",
				},
				{ type: "toolCall", id: "tc-read-1", name: "read", arguments: { path: "apps/web/src/pages/workspace/WorkspaceSidebars.tsx", offset: 180, limit: 60 } },
				{ type: "toolCall", id: "tc-grep-1", name: "grep", arguments: { pattern: "surface-popover", path: "apps/web/src/nodes/workspace" } },
			],
		}),
		toolResult(
			"t3",
			"t2",
			iso(27.3 * MIN),
			"tc-read-1",
			"read",
			"const isAgentSidebar = domain === \"agents\" && !isCodeSidebar && !isBrowserSidebar && !isDesktopSidebar;\n\n<section className=\"flex min-h-0 flex-1 flex-col\" aria-label=\"Agents\">\n  <AgentRail ... />\n</section>",
			{ durationMs: 14 },
		),
		toolResult(
			"t4",
			"t3",
			iso(27.25 * MIN),
			"tc-grep-1",
			"grep",
			"apps/web/src/nodes/workspace/ComposerDock.tsx:1270: className=\"surface-popover w-[min(460px,calc(100vw-24px))] rounded-md border border-menu-line bg-float p-1\"\napps/web/src/nodes/workspace/DraftThreadView.tsx:620: \"surface-popover p-2 text-meta\"",
			{ durationMs: 22 },
		),
		entry("t5", "t4", iso(26.6 * MIN), {
			role: "assistant",
			model: "claude-sonnet-5-5",
			durationMs: 18_200,
			ttftMs: 310,
			content: [
				{
					type: "thinking",
					thinking:
						"The popovers already rely on the shared `.surface-popover` elevation. Next I'll update `styles.css` tokens and the sidebar padding. After that I'll run the design-system gate and the layout snapshot tests.",
				},
				{
					type: "toolCall",
					id: "tc-edit-1",
					name: "edit",
					arguments: {
						path: "apps/web/src/styles.css",
						oldText: "--shadow-composer: 0 0 0 1px rgb(0 0 0 / 0.1);\n--shadow-popover: 0 2px 6px rgb(0 0 0 / 0.08);",
						newText: "--shadow-composer: 0 4px 16px -4px rgb(28 27 25 / 0.06);\n--shadow-popover: 0 8px 28px -8px rgb(28 27 25 / 0.14);",
					},
				},
				{ type: "toolCall", id: "tc-bash-1", name: "bash", arguments: { command: "pnpm exec vitest run tests/design-system-gate.test.ts --maxWorkers=1" } },
			],
		}),
		toolResult(
			"t6",
			"t5",
			iso(26.3 * MIN),
			"tc-edit-1",
			"edit",
			"Updated apps/web/src/styles.css (+2 -2)",
			{ durationMs: 38 },
		),
		toolResult(
			"t7",
			"t6",
			iso(25.9 * MIN),
			"tc-bash-1",
			"bash",
			" ✓ tests/design-system-gate.test.ts (1 test) 214ms\n ✓ tests/late-parts-gate.test.ts (1 test) 105ms\n\n Test Files  2 passed (2)\n      Tests  2 passed (2)",
			{ durationMs: 3_140 },
		),
		entry("t8", "t7", iso(25.6 * MIN), {
			role: "assistant",
			model: "claude-sonnet-5-5",
			durationMs: 9_800,
			ttftMs: 280,
			content: [
				{
					type: "text",
					text: [
						"Landed the first pass. Here is what changed in the shell:",
						"",
						"| Area | Before | After |",
						"| --- | --- | --- |",
						"| Sidebar | Three nested scroll areas | One middle scroll region, pinned footer |",
						"| Highlights card | Floating over the transcript | Docked in the inspector rail |",
						"| Composer | Double `1px` ring on focus | Single-layer shadow + hairline border |",
						"",
						"All shared tokens live in `apps/web/src/styles.css`; the gate caught one stray `0 0 0 1px` shadow in the old card and it is now gone.",
						"",
						"```ts",
						"// apps/web/src/nodes/workspace/AgentRail.tsx",
						"const scrollOnly = \"min-h-0 flex-1 overflow-y-auto scroll-stable\";",
						"```",
						"",
						"Next I'll verify the dark theme pairings and capture the 11-view Pika Lookbook.",
					].join("\n"),
				},
			],
		}),
		entry("t9", "t8", iso(18 * MIN), {
			role: "user",
			content: [
				{
					type: "text",
					text: "很好。再把右侧的 Changes 面板补上，并在暗色模式下检查一下对比度；顺便跑一遍 `pnpm run typecheck`。",
				},
			],
		}),
		entry("t10", "t9", iso(17.5 * MIN), {
			role: "assistant",
			model: "claude-sonnet-5-5",
			durationMs: 14_600,
			ttftMs: 340,
			content: [
				{
					type: "thinking",
					thinking:
						"Checking the changed-files list and the dark theme tokens. The inspector already derives rows from `floatingHighlights`, so I just need to wire the docked panel and verify contrast pairs.",
				},
				{ type: "toolCall", id: "tc-read-2", name: "read", arguments: { path: "apps/web/src/nodes/workspace/FloatingHighlightsCard.tsx", offset: 1, limit: 80 } },
				{ type: "toolCall", id: "tc-bash-2", name: "bash", arguments: { command: "pnpm run typecheck" } },
			],
		}),
		toolResult("t11", "t10", iso(17.2 * MIN), "tc-read-2", "read", "export interface FloatingHighlightsChangedFile { path: string; insertions: number; deletions: number; }", {
			durationMs: 11,
		}),
		toolResult("t12", "t11", iso(16.9 * MIN), "tc-bash-2", "bash", "tsc -p tsconfig.json && pnpm -r --if-present typecheck\n✓ all packages clean", {
			durationMs: 6_720,
		}),
		entry("t13", "t12", iso(16.6 * MIN), {
			role: "assistant",
			model: "claude-sonnet-5-5",
			durationMs: 7_900,
			ttftMs: 260,
			content: [
				{
					type: "text",
					text: "已补上右侧 Changes 面板，并核对暗色主题的 18 组前景/背景对比度（最低 4.79:1）。`pnpm run typecheck` 全部通过，变更文件如下：\n\n- `apps/web/src/nodes/workspace/WorkspaceCanvas.tsx`：停靠 inspector 与 changed-files 列表\n- `apps/web/src/nodes/workspace/AgentRail.tsx`：合并滚动区域，固定底部 Fleet／Settings\n- `apps/web/src/styles.css`：单层描边 + 弹层阴影 token\n\n接下来跑一遍 11 视图的定妆照并检查布局。",
				},
			],
		}),
		{
			id: "c1",
			parentId: "t13",
			type: "custom_message",
			customType: "relay-message",
			display: true,
			timestamp: iso(12 * MIN),
			content:
				"[relay] @pika-dev in #pika-012-release: Owner is holding v0.12.0-rc2 until desktop QA signs off. Please confirm the sidebar, collaboration strips and 11-view capture are ready, then post the diff stat here.\n\nReply with relay_room or relay_send.",
			details: {
				id: "relay-in-7102",
				room: "pika-012-release",
				from: {
					kind: "bot",
					botId: "bot_pika_dev",
					slug: "pika-dev",
					name: "Pika Dev",
					device: "macbook",
					deviceName: "MacBook Pro M4 Max",
					project: "pika",
				},
				mentions: ["atlas"],
				text:
					"Owner is holding v0.12.0-rc2 until desktop QA signs off. Please confirm the sidebar, collaboration strips and 11-view capture are ready, then post the diff stat in this room.",
				sentAt: iso(12 * MIN),
				urgent: false,
				hops: 1,
			},
		} as unknown as AgentAttachEntry,
		{
			id: "c2",
			parentId: "c1",
			type: "custom",
			customType: "relay-sent",
			timestamp: iso(11 * MIN),
			data: {
				id: "relay-out-7103",
				room: "pika-012-release",
				text:
					"Sidebar, docked Inspector and collaboration strips are green — the 11-view capture is running now. I will post the worktree +N -M diff stat and any dark-theme issues back here as soon as it finishes.",
				status: "delivered",
				at: iso(11 * MIN),
				mentions: ["pika-dev"],
				notified: [{ kind: "bot", botId: "bot_pika_dev", slug: "pika-dev", name: "Pika Dev" }],
				wokenBots: [{ kind: "bot", botId: "bot_pika_dev", slug: "pika-dev", name: "Pika Dev" }],
				hops: 1,
			},
		} as unknown as AgentAttachEntry,
	];

	const macAgents: AgentInfo[] = [
		agent("ag-ui", "重构 Workspace 侧栏与 Composer 布局", {
			sessionId: "sess-ag-ui",
			runState: "running",
			cwd: pikaWorktree,
			checkoutId: pikaCheckout.id,
			worktreePath: pikaWorktree,
			projectName: "pika",
			projectKey: "repo:github.com/pika-labs/pika",
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			thinking: "high",
			serviceTier: "fast",
			createdAt: now - 29 * MIN,
			updatedAt: now - 28_000,
			pid: 48210,
			generation: 3,
			contextUsage: { tokens: 54_800, contextWindow: 1_000_000, percent: 5 },
			activeDescendants: 1,
			subagents: 2,
			face: 2,
			telemetry: {
				recent: [
					{ kind: "edit", what: "AgentRail.tsx", at: now - 8_000, live: true },
					{ kind: "run", what: "pnpm lint", at: now - 24_000 },
					{ kind: "read", what: "inbox.ts", at: now - 60_000, n: 9 },
					{ kind: "agent", at: now - 180_000, n: 2 },
				],
				compactions: 2,
				models: ["claude-sonnet-5-5", "gpt-6.2-astra"],
				usage: { input: 40_000, output: 46_000, thinking: 0, cacheRead: 2_760_000, cacheWrite: 0, totalTokens: 2_846_000 },
			},
		}),
		agent("ag-review", "审查 RFC-017 ingest 所有权边界", {
			sessionId: "sess-ag-review",
			runState: "waiting_approval",
			cwd: pikaMain,
			checkoutId: pikaCheckout.id,
			worktreePath: pikaMain,
			projectName: "pika",
			projectKey: "repo:github.com/pika-labs/pika",
			provider: "anthropic",
			model: "claude-opus-5-5",
			thinking: "high",
			createdAt: now - 42 * MIN,
			updatedAt: now - 3 * MIN,
			generation: 1,
			face: 5,
			contextUsage: { tokens: 88_400, contextWindow: 200_000, percent: 44 },
			telemetry: {
				recent: [
					{ kind: "edit", what: "ingest.rs", at: now - 190_000, n: 3 },
					{ kind: "run", what: "cargo test", at: now - 210_000 },
				],
				compactions: 0,
				models: ["claude-opus-5-5"],
				usage: { input: 22_000, output: 8_400, thinking: 0, cacheRead: 96_000, cacheWrite: 0, totalTokens: 126_400 },
			},
			pendingRequests: [
				{
					id: "req-diff-ingest",
					method: "diff_review",
					title: "Apply edit to crates/pika-core/src/ingest.rs",
					createdAt: now - 3 * MIN,
					payload: {
						path: "crates/pika-core/src/ingest.rs",
						before: "fn commit_batch(&mut self, batch: &Batch) -> Result<()> {\n    self.write_objects(batch)?;\n    self.append_manifest(batch)\n}",
						after: "fn commit_batch(&mut self, batch: &Batch) -> Result<()> {\n    self.write_objects(batch)?;\n    self.append_manifest(batch)?;\n    self.advance_head(batch.seq)\n}",
						tool: "edit",
					},
				},
			],
		}),
		agent("ag-translate", "翻译 v0.12.0 发布说明并同步 change log", {
			sessionId: "sess-ag-translate",
			runState: "idle",
			cwd: pikaMain,
			checkoutId: pikaCheckout.id,
			worktreePath: pikaMain,
			projectName: "pika",
			projectKey: "repo:github.com/pika-labs/pika",
			provider: "openai",
			model: "gpt-6.2-astra",
			thinking: "medium",
			createdAt: now - 3 * HOUR,
			updatedAt: now - 52 * MIN,
			completedTurn: 2,
			face: 8,
			contextUsage: { tokens: 142_000, contextWindow: 200_000, percent: 71 },
			telemetry: {
				recent: [{ kind: "reply", at: now - 52 * MIN }],
				compactions: 1,
				models: ["gpt-6.2-astra", "claude-sonnet-5-5"],
				usage: { input: 18_000, output: 12_000, thinking: 0, cacheRead: 64_000, cacheWrite: 0, totalTokens: 94_000 },
			},
		}),
		agent("ag-latex", "修复 LaTeX 编译缓存导致的 stale PDF", {
			sessionId: "sess-ag-latex",
			runState: "idle",
			cwd: paperPath,
			checkoutId: paperCheckout.id,
			worktreePath: paperPath,
			projectName: "paper-icml",
			projectKey: "repo:github.com/pika-labs/paper-icml",
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			thinking: "medium",
			createdAt: now - 5 * HOUR,
			updatedAt: now - 2.4 * HOUR,
			face: 12,
		}),
		agent("ag-rebuttal", "整理 ICML rebuttal 实验表格", {
			sessionId: "sess-ag-rebuttal",
			runState: "waiting_input",
			cwd: paperPath,
			checkoutId: paperCheckout.id,
			worktreePath: paperPath,
			projectName: "paper-icml",
			projectKey: "repo:github.com/pika-labs/paper-icml",
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			thinking: "high",
			createdAt: now - 4 * HOUR,
			updatedAt: now - 18 * MIN,
			face: 14,
			contextUsage: { tokens: 118_000, contextWindow: 200_000, percent: 59 },
			telemetry: {
				recent: [
					{ kind: "edit", what: "rebuttal.tex", at: now - 19 * MIN, n: 3 },
					{ kind: "run", what: "latexmk", at: now - 21 * MIN },
				],
				compactions: 0,
				models: ["claude-sonnet-5-5"],
				usage: { input: 34_000, output: 15_000, thinking: 0, cacheRead: 210_000, cacheWrite: 0, totalTokens: 259_000 },
			},
			pendingRequests: [
				{
					id: "req-confirm-rebuttal",
					method: "input",
					title: "Which figure should replace Table 3 in the rebuttal?",
					placeholder: "Figure or path…",
					createdAt: now - 18 * MIN,
				},
			],
		}),
		agent("ag-wasm", "Rebuild pika-edge wasm bundle & clippy gate", {
			sessionId: "sess-ag-wasm",
			runState: "running",
			cwd: infraPath,
			checkoutId: infraCheckout.id,
			worktreePath: infraPath,
			projectName: "infra-edge",
			projectKey: "repo:github.com/pika-labs/infra-edge",
			provider: "openai",
			model: "gpt-6.2-astra",
			thinking: "medium",
			createdAt: now - 35 * MIN,
			updatedAt: now - 12_000,
			pid: 51904,
			generation: 2,
			contextUsage: { tokens: 31_200, contextWindow: 1_050_000, percent: 3 },
			face: 18,
			telemetry: {
				recent: [
					{ kind: "run", what: "cargo clippy", at: now - 12_000, live: true },
					{ kind: "edit", what: "Cargo.toml", at: now - 120_000 },
				],
				compactions: 1,
				models: ["gpt-6.2-astra"],
				usage: { input: 12_000, output: 3_400, thinking: 0, cacheRead: 48_000, cacheWrite: 0, totalTokens: 63_400 },
			},
		}),
		agent("ag-wifi", "Investigate relay reconnect loop on flaky Wi-Fi", {
			sessionId: "sess-ag-wifi",
			runState: "hibernated",
			cwd: infraPath,
			checkoutId: infraCheckout.id,
			worktreePath: infraPath,
			projectName: "infra-edge",
			projectKey: "repo:github.com/pika-labs/infra-edge",
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			thinking: "low",
			createdAt: now - 26 * HOUR,
			updatedAt: now - 19 * HOUR,
			face: 21,
		}),
		agent("ag-delegate", "Decompose RFC-017 ownership checks across workers", {
			sessionId: "sess-ag-delegate",
			runState: "running",
			cwd: pikaMain,
			checkoutId: pikaCheckout.id,
			worktreePath: pikaMain,
			projectName: "pika",
			projectKey: "repo:github.com/pika-labs/pika",
			provider: "google",
			model: "gemini-3.5-pro",
			thinking: "high",
			createdAt: now - 22 * MIN,
			updatedAt: now - 25_000,
			face: 4,
			subagents: 3,
			contextUsage: { tokens: 96_000, contextWindow: 1_000_000, percent: 10 },
			telemetry: {
				recent: [
					{ kind: "agent", at: now - 30_000, n: 3 },
					{ kind: "reply", at: now - 3 * MIN },
				],
				compactions: 0,
				models: ["gemini-3.5-pro", "claude-sonnet-5-5"],
				usage: { input: 26_000, output: 9_200, thinking: 0, cacheRead: 150_000, cacheWrite: 0, totalTokens: 185_200 },
			},
		}),
		agent("ag-retry", "Retry flaky relay deploy health check", {
			sessionId: "sess-ag-retry",
			runState: "running",
			cwd: infraPath,
			checkoutId: infraCheckout.id,
			worktreePath: infraPath,
			projectName: "infra-edge",
			projectKey: "repo:github.com/pika-labs/infra-edge",
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			thinking: "medium",
			createdAt: now - 14 * MIN,
			updatedAt: now - 8_000,
			face: 9,
			contextUsage: { tokens: 64_000, contextWindow: 200_000, percent: 32 },
			telemetry: {
				recent: [
					{ kind: "retry", at: now - 8_000, live: true, n: 2 },
					{ kind: "run", what: "pnpm deploy", at: now - 2 * MIN, bad: true },
				],
				compactions: 0,
				models: ["claude-sonnet-5-5"],
				usage: { input: 17_000, output: 4_800, thinking: 0, cacheRead: 72_000, cacheWrite: 0, totalTokens: 93_800 },
			},
		}),
		agent("ag-quota", "Rebuild bibtex cache after provider quota", {
			sessionId: "sess-ag-quota",
			runState: "hibernated",
			exited: { code: 1, signal: null },
			cwd: paperPath,
			checkoutId: paperCheckout.id,
			worktreePath: paperPath,
			projectName: "paper-icml",
			projectKey: "repo:github.com/pika-labs/paper-icml",
			provider: "google",
			model: "gemini-3.5-pro",
			createdAt: now - 52 * MIN,
			updatedAt: now - 42 * MIN,
			face: 16,
			failedTurn: { turn: 2, reason: "The model provider refused the request: its limit is used up for now.", kind: "quota" },
			telemetry: {
				recent: [{ kind: "run", what: "bibtex", at: now - 42 * MIN, bad: true }],
				compactions: 0,
				models: ["gemini-3.5-pro"],
			},
		}),
	];

	const macTerminals: TerminalInfo[] = [
		{
			terminalId: "term-mac-1",
			title: "zsh",
			cwd: pikaWorktree,
			cols: 120,
			rows: 32,
			pid: 44120,
			createdAt: now - 34 * MIN,
			argv: ["/bin/zsh", "-l"],
			checkoutId: pikaCheckout.id,
			worktreePath: pikaWorktree,
		},
		{
			terminalId: "term-mac-2",
			title: "git rebase",
			cwd: paperPath,
			cols: 100,
			rows: 28,
			pid: 44310,
			createdAt: now - 55 * MIN,
			argv: ["/bin/zsh", "-l"],
			checkoutId: paperCheckout.id,
			worktreePath: paperPath,
		},
	];

	const agUiOrchestration: OrchestrationStateSnapshot = {
		version: 1,
		sessionId: "sess-ag-ui",
		updatedAt: now,
		swarmActive: true,
		board: {
			version: 1,
			sessionId: "sess-ag-ui",
			updatedAt: now,
			cards: [
				{ id: "c-inspector", title: "Verify floating inspector layout", status: "doing", workerId: "w-verifier", updatedAt: now - 12_000 },
				{ id: "c-rings", title: "Audit subagent face rings", status: "blocked", workerId: "w-parser", note: "Waiting on parent review", updatedAt: now - 45_000 },
				{ id: "c-lookbook", title: "Capture 22 lookbook portraits", status: "done", updatedAt: now - 4 * MIN },
				{ id: "c-logs", title: "Polish process log tail", status: "todo", updatedAt: now - 2 * MIN },
			],
		},
		workers: [
			{
				id: "w-parser",
				kind: "agent",
				role: "parser",
				description: "Audit subagent face rings",
				status: "blocked",
				model: "gpt-6.2-astra",
				cardId: "c-rings",
				startedAt: now - 5 * MIN,
				updatedAt: now - 45_000,
			},
			{
				id: "w-verifier",
				kind: "agent",
				role: "verifier",
				description: "Verify floating inspector layout",
				status: "running",
				model: "claude-sonnet-5-5",
				activeTool: "edit",
				cardId: "c-inspector",
				worktree: { path: `${pikaWorktree}-verify`, branch: "minhuw/v012-inspector-verify", status: "active" },
				startedAt: now - 6 * MIN,
				updatedAt: now - 12_000,
			},
			{
				id: "w-docs",
				kind: "agent",
				role: "docs",
				description: "Draft DESIGN_SYSTEM inspector section",
				status: "running",
				model: "claude-opus-5-5",
				activeTool: "run",
				worktree: { path: `${pikaWorktree}-docs`, branch: "minhuw/v012-inspector-docs", status: "active" },
				startedAt: now - 3 * MIN,
				updatedAt: now - 20_000,
			},
			{
				id: "w-css",
				kind: "agent",
				role: "stylist",
				description: "Align inspector text axis",
				status: "running",
				model: "claude-sonnet-5-5",
				activeTool: "read",
				startedAt: now - 2 * MIN,
				updatedAt: now - 8_000,
			},
			{
				id: "w-done",
				kind: "agent",
				role: "reviewer",
				description: "Capture dark theme contrast",
				status: "done",
				model: "gpt-6.2-astra",
				startedAt: now - 12 * MIN,
				finishedAt: now - 4 * MIN,
				updatedAt: now - 4 * MIN,
			},
		],
		herderRuns: [],
		councils: [],
	};

	const agUiProcesses: Record<string, unknown>[] = [
		{
			id: "proc-web",
			name: "web",
			command: "pnpm --filter @pika/web dev",
			cwd: pikaWorktree,
			owner: "sess-ag-ui",
			status: "ready",
			kind: "service",
			urls: ["http://localhost:5173"],
			startedAt: now - 8 * MIN,
			readyAt: now - 8 * MIN + 1_500,
			pid: 50123,
			restarts: 0,
			logBytes: 2_048,
		},
		{
			id: "proc-typecheck",
			name: "typecheck",
			command: "pnpm --filter @pika/web exec tsc --noEmit",
			cwd: pikaWorktree,
			owner: "sess-ag-ui",
			status: "running",
			kind: "task",
			urls: [],
			startedAt: now - 42_000,
			pid: 50201,
			restarts: 0,
			logBytes: 512,
		},
		{
			id: "proc-lint",
			name: "lint",
			command: "pnpm run lint",
			cwd: pikaWorktree,
			owner: "sess-ag-ui",
			status: "exited",
			kind: "task",
			urls: [],
			startedAt: now - 2 * MIN,
			endedAt: now - 20_000,
			exitCode: 0,
			signal: null,
			pid: 50190,
			restarts: 0,
			logBytes: 300,
		},
	];

	const agUiProcessLogs: Record<string, string> = {
		"proc-web":
			"VITE v8.0.0  ready in 412 ms\n\n  ➜  Local:   http://localhost:5173/\n  ➜  Network: use --host to expose\n  ➜  press h + enter to show help\nhmr update apps/web/src/nodes/workspace/FloatingHighlightsCard.tsx\n",
		"proc-typecheck":
			"$ pnpm --filter @pika/web exec tsc --noEmit\n> @pika/web@0.11.0 typecheck\n> tsc -p tsconfig.json\n\nchecking 412 files…\n",
		"proc-lint": "> @pika/web@0.11.0 lint\nChecked 412 files in 38ms. No fixes applied.\n",
	};

	const macThreads: Record<string, ShowcaseAgentThread> = {
		"ag-ui": {
			entries: richEntries,
			streaming: { messageId: "stream-1" },
			orchestrationState: agUiOrchestration,
			processes: agUiProcesses,
			processLogs: agUiProcessLogs,
		},
		"ag-review": {
			entries: [
				entry("rv1", null, iso(40 * MIN), {
					role: "user",
					content: [{ type: "text", text: "Review the ingest ownership boundary in RFC-017 and flag anything that breaks crash safety." }],
				}),
				entry("rv2", "rv1", iso(35 * MIN), {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Reading the prepare/commit pair and the GC intent sweep." },
						{ type: "toolCall", id: "rv-tc-1", name: "read", arguments: { path: "crates/pika-core/src/ingest.rs" } },
					],
				}),
				toolResult("rv3", "rv2", iso(34.9 * MIN), "rv-tc-1", "read", "fn prepare_batch(...) -> Result<PreparedBatch>", { durationMs: 16 }),
				entry("rv4", "rv3", iso(34 * MIN), {
					role: "assistant",
					content: [
						{
							type: "text",
							text: "The boundary is sound, but `commit_batch` currently advances the manifest without advancing the head sequence. I prepared a small patch in `crates/pika-core/src/ingest.rs` for your review.",
						},
					],
				}),
			],
		},
	};

	// --- Node 2: linux-build-01 ------------------------------------------------------------------------
	const linuxHome = "/home/ci";
	const linuxPika = `${linuxHome}/pika`;
	const linuxCheckout = checkout("d", "pika", linuxPika, "main");
	const linuxAgents: AgentInfo[] = [
		agent("ag-clippy", "Run Rust workspace test & clippy", {
			sessionId: "sess-ag-clippy",
			runState: "running",
			cwd: linuxPika,
			checkoutId: linuxCheckout.id,
			worktreePath: linuxPika,
			projectName: "pika",
			projectKey: "repo:github.com/pika-labs/pika",
			provider: "openai",
			model: "gpt-6.2-astra",
			thinking: "medium",
			createdAt: now - 26 * MIN,
			updatedAt: now - 16_000,
			pid: 21877,
			contextUsage: { tokens: 21_400, contextWindow: 1_050_000, percent: 2 },
			face: 11,
			telemetry: {
				recent: [
					{ kind: "run", what: "cargo test", at: now - 16_000, live: true },
					{ kind: "read", what: "lib.rs", at: now - 70_000, n: 4 },
				],
				compactions: 1,
				models: ["gpt-6.2-astra", "gemini-3.5-pro"],
				usage: { input: 8_000, output: 2_100, thinking: 0, cacheRead: 32_000, cacheWrite: 0, totalTokens: 42_100 },
			},
		}),
		agent("ag-perf", "Benchmark 1-year corpus latency", {
			sessionId: "sess-ag-perf",
			runState: "idle",
			cwd: linuxPika,
			checkoutId: linuxCheckout.id,
			worktreePath: linuxPika,
			projectName: "pika",
			projectKey: "repo:github.com/pika-labs/pika",
			provider: "openai",
			model: "gpt-6.2-astra",
			createdAt: now - 4 * HOUR,
			updatedAt: now - 70 * MIN,
			face: 23,
		}),
	];
	const linuxThreads: Record<string, ShowcaseAgentThread> = {
		"ag-clippy": {
			entries: [
				entry("lc1", null, iso(26 * MIN), { role: "user", content: [{ type: "text", text: "Run the full Rust workspace tests and clippy on this build host." }] }),
				entry("lc2", "lc1", iso(25 * MIN), {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "lc-tc-1", name: "bash", arguments: { command: "cargo test --locked --workspace" } },
					],
				}),
				toolResult("lc3", "lc2", iso(24 * MIN), "lc-tc-1", "bash", "test result: ok. 412 passed; 0 failed; 0 ignored", { durationMs: 62_000 }),
				entry("lc4", "lc3", iso(23 * MIN), {
					role: "assistant",
					content: [{ type: "text", text: "Workspace tests passed (412). Running clippy with `-D warnings` now…" }],
				}),
			],
		},
	};

	// --- Node 3: studio-gpu-02 -------------------------------------------------------------------------
	const gpuHome = "/home/minhu";
	const gpuPaper = `${gpuHome}/paper-icml`;
	const gpuCheckout = checkout("e", "paper-icml", gpuPaper, "icml-2026-rebuttal");
	const gpuAgents: AgentInfo[] = [
		agent("ag-train", "Train rebuttal ablation baseline (seed 3/3)", {
			sessionId: "sess-ag-train",
			runState: "running",
			cwd: gpuPaper,
			checkoutId: gpuCheckout.id,
			worktreePath: gpuPaper,
			projectName: "paper-icml",
			projectKey: "repo:github.com/pika-labs/paper-icml",
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			thinking: "high",
			createdAt: now - 52 * MIN,
			updatedAt: now - 21_000,
			pid: 9042,
			contextUsage: { tokens: 41_200, contextWindow: 1_000_000, percent: 4 },
			face: 6,
			telemetry: {
				recent: [{ kind: "run", what: "python train.py", at: now - 21_000, live: true }],
				compactions: 0,
				models: ["claude-sonnet-5-5"],
				usage: { input: 14_000, output: 3_900, thinking: 0, cacheRead: 40_000, cacheWrite: 0, totalTokens: 57_900 },
			},
		}),
	];
	const gpuThreads: Record<string, ShowcaseAgentThread> = {
		"ag-train": {
			entries: [
				entry("gt1", null, iso(50 * MIN), { role: "user", content: [{ type: "text", text: "Run the third ablation seed and write the numbers into results/ablation-seed3.csv." }] }),
				entry("gt2", "gt1", iso(49 * MIN), {
					role: "assistant",
					content: [{ type: "toolCall", id: "gt-tc-1", name: "bash", arguments: { command: "python train.py --config configs/ablation.yaml --seed 3" } }],
				}),
			],
		},
	};

	// --- Node 4: mini-ci-03 (offline) ------------------------------------------------------------------
	const offlineCheckout = checkout("f", "infra-edge", "/srv/ci/infra-edge", "main");
	const offlineAgents: AgentInfo[] = [
		agent("ag-nightly", "Nightly packet capture summary", {
			sessionId: "sess-ag-nightly",
			runState: "idle",
			cwd: "/srv/ci/infra-edge",
			checkoutId: offlineCheckout.id,
			worktreePath: "/srv/ci/infra-edge",
			projectName: "infra-edge",
			projectKey: "repo:github.com/pika-labs/infra-edge",
			createdAt: now - 40 * HOUR,
			updatedAt: now - 16 * HOUR,
			face: 19,
		}),
	];

	const workersFor = (agents: AgentInfo[], nowMs: number): NodeWorkerDiagnostic[] =>
		agents
			.filter((a) => a.runState === "running" && a.pid)
			.map((a) => ({
				agentId: a.agentId,
				rootSessionId: a.rootSessionId,
				pid: a.pid!,
				rssBytes: (a.agentId === "ag-ui" ? 312 : a.agentId === "ag-wasm" ? 248 : 286) * 1024 * 1024,
				heapUsedBytes: (a.agentId === "ag-ui" ? 176 : 132) * 1024 * 1024,
				runState: a.runState,
				uptimeMs: Math.max(60_000, nowMs - (a.createdAt ?? nowMs)),
			}));

	const macDiagnostics: NodeDiagnosticsResult = {
		os: "darwin",
		arch: "arm64",
		nodeVersion: "v24.19.0",
		daemonVersion: "0.12.0",
		uptimeMs: 3 * 24 * HOUR + 4 * HOUR,
		daemonRssBytes: 192 * 1024 * 1024,
		hostTotalMemBytes: 128 * 1024 ** 3,
		hostFreeMemBytes: 54 * 1024 ** 3,
		cpuCount: 16,
		cpuModel: "Apple M4 Max",
		loadAvg: [2.84, 2.41, 2.18],
		hostUptimeSec: 3 * 86_400 + 4 * 3_600,
		disks: [
			{ path: "/Users/minhu/.pika-node", freeBytes: 612 * 1024 ** 3, totalBytes: 1024 * 1024 ** 3, freePercent: 59, lowSpace: false },
		],
		workers: workersFor(macAgents, now),
		activeProcessesCount: 4,
		rttMs: 8,
		iceCandidateType: "host",
		lingerStatus: "not_applicable",
		sandbox: {
			enabled: true,
			available: true,
			backend: "seatbelt",
			allowNetwork: false,
			allowWriteOutsideWorkspace: false,
			writableRoots: [pikaWorktree, pikaMain],
			blockedCount: 2,
			lastDeniedAt: now - 12 * MIN,
			platform: "macos",
			note: "Workspace-confined sandbox active for agent shells",
		} as NodeDiagnosticsResult["sandbox"],
	};

	const linuxDiagnostics: NodeDiagnosticsResult = {
		os: "linux",
		arch: "x64",
		nodeVersion: "v24.18.1",
		daemonVersion: "0.12.0",
		uptimeMs: 11 * 24 * HOUR + 6 * HOUR,
		daemonRssBytes: 168 * 1024 * 1024,
		hostTotalMemBytes: 64 * 1024 ** 3,
		hostFreeMemBytes: 37 * 1024 ** 3,
		cpuCount: 16,
		cpuModel: "AMD EPYC 7B13",
		loadAvg: [3.12, 2.76, 2.05],
		hostUptimeSec: 11 * 86_400 + 6 * 3_600,
		disks: [
			{ path: "/var/lib/pika-node", freeBytes: 318 * 1024 ** 3, totalBytes: 512 * 1024 ** 3, freePercent: 62, lowSpace: false },
		],
		workers: workersFor(linuxAgents, now),
		activeProcessesCount: 2,
		rttMs: 19,
		iceCandidateType: "srflx",
		lingerStatus: "disabled",
		sandbox: {
			enabled: false,
			available: true,
			backend: "bubblewrap",
			allowNetwork: false,
			allowWriteOutsideWorkspace: false,
			writableRoots: [linuxPika],
			blockedCount: 0,
			platform: "linux",
			note: "Sandbox not enabled on this build host",
		} as NodeDiagnosticsResult["sandbox"],
	};

	const gpuDiagnostics: NodeDiagnosticsResult = {
		os: "linux",
		arch: "x64",
		nodeVersion: "v24.19.0",
		daemonVersion: "0.12.0",
		uptimeMs: 2 * 24 * HOUR + 9 * HOUR,
		daemonRssBytes: 204 * 1024 * 1024,
		hostTotalMemBytes: 256 * 1024 ** 3,
		hostFreeMemBytes: 184 * 1024 ** 3,
		cpuCount: 64,
		cpuModel: "AMD EPYC 9454",
		loadAvg: [18.4, 16.2, 14.8],
		hostUptimeSec: 2 * 86_400 + 9 * 3_600,
		disks: [
			{ path: "/var/lib/pika-node", freeBytes: 1.42 * 1024 ** 4, totalBytes: 2 * 1024 ** 4, freePercent: 71, lowSpace: false },
		],
		workers: workersFor(gpuAgents, now),
		activeProcessesCount: 3,
		rttMs: 24,
		iceCandidateType: "relay",
		lingerStatus: "enabled",
	};

	const offlineDiagnostics: NodeDiagnosticsResult = {
		os: "linux",
		arch: "arm64",
		nodeVersion: "v22.19.0",
		daemonVersion: "0.11.0",
		uptimeMs: 0,
		daemonRssBytes: 0,
		disks: [],
		workers: [],
		activeProcessesCount: 0,
	};

	const nodes: ShowcaseNodeSpec[] = [
		{
			id: "macbook",
			name: "MacBook Pro M4 Max",
			host: "minhu-macbook.local",
			online: true,
			home: "/Users/minhu",
			role: "admin",
			checkouts: [pikaCheckout, paperCheckout, infraCheckout],
			terminals: macTerminals,
			agents: macAgents,
			diagnostics: macDiagnostics,
			threads: macThreads,
		},
		{
			id: "linux-build-01",
			name: "linux-build-01",
			host: "10.0.14.8",
			online: true,
			home: linuxHome,
			role: "admin",
			checkouts: [linuxCheckout],
			terminals: [],
			agents: linuxAgents,
			diagnostics: linuxDiagnostics,
			threads: linuxThreads,
		},
		{
			id: "studio-gpu-02",
			name: "studio-gpu-02",
			host: "studio-gpu.lan",
			online: true,
			home: gpuHome,
			role: "viewer",
			checkouts: [gpuCheckout],
			terminals: [],
			agents: gpuAgents,
			diagnostics: gpuDiagnostics,
			threads: gpuThreads,
		},
		{
			id: "mini-ci-03",
			name: "mini-ci-03",
			host: "mini-ci.lan",
			online: false,
			home: "/home/ci",
			role: "admin",
			checkouts: [offlineCheckout],
			terminals: [],
			agents: offlineAgents,
			diagnostics: offlineDiagnostics,
			threads: {},
		},
	];

	// --- Workspace projects / logical projects -------------------------------------------------========
	const workspaceKeys = (item: WorkspaceKeyItem): string | null =>
		item.repository ? `repo:${item.repository}` : item.project ? `local:${item.project}@node:${item.node}` : null;

	const updatedAt = iso(2 * HOUR);
	const workspaceProjects: WorkspaceProjectRow[] = [
		{ key: "repo:https://github.com/pika-labs/pika", name: "pika", collapsed: false, updatedAt },
		{ key: "repo:https://github.com/pika-labs/paper-icml", name: "paper-icml", collapsed: false, updatedAt },
		{ key: "repo:https://github.com/pika-labs/infra-edge", name: "infra-edge", collapsed: false, updatedAt },
	];

	const repoLink = (projectId: string, repoKey: string) => ({
		projectId,
		repoKey,
		isLegacyDefault: true,
		reboundTo: null,
		createdAt: updatedAt,
		updatedAt,
	});
	const logicalProjects: LogicalProject[] = [
		{
			id: "proj_pika",
			key: "proj_pika",
			name: "pika",
			collapsed: false,
			published: true,
			repos: [repoLink("proj_pika", "repo:https://github.com/pika-labs/pika")],
			createdAt: updatedAt,
			updatedAt,
		},
		{
			id: "proj_paper",
			key: "proj_paper",
			name: "paper-icml",
			collapsed: false,
			published: false,
			repos: [repoLink("proj_paper", "repo:https://github.com/pika-labs/paper-icml")],
			createdAt: updatedAt,
			updatedAt,
		},
		{
			id: "proj_infra",
			key: "proj_infra",
			name: "infra-edge",
			collapsed: false,
			published: false,
			repos: [repoLink("proj_infra", "repo:https://github.com/pika-labs/infra-edge")],
			createdAt: updatedAt,
			updatedAt,
		},
	];

	const workspaces: WorkspaceSummary[] = [
		{
			id: "ws_release",
			slug: "pika-012-release",
			name: "Pika 0.12.0 Release",
			roomName: "#pika-012-release",
			memberCount: 5,
			unreadCount: 2,
			createdAt: iso(48 * HOUR),
			updatedAt: iso(12 * MIN),
		},
		{
			id: "ws_latex",
			slug: "latex-pipeline",
			name: "LaTeX Pipeline",
			roomName: "#latex-pipeline",
			memberCount: 3,
			unreadCount: 0,
			createdAt: iso(72 * HOUR),
			updatedAt: iso(2 * HOUR),
		},
	];

	// --- Unified Needs you attention feed --------------------------------------------------------------
	const attention: AttentionItem[] = [
		{
			id: "att-approve-diff",
			itemId: "att-approve-diff",
			kind: "host_approval",
			source: "conv",
			state: "open",
			priority: "high",
			attentionSeq: 14,
			projRev: 2,
			convId: "cc_rollout",
			nodeId: "macbook",
			toolName: "git_push",
			title: "Approve git push to minhuw/v012-ui-10views-harness",
			body: "The agent staged 3 commits from the workspace worktree and wants to push to the remote branch.",
			targetSummary: "pika · minhuw/v012-ui-10views-harness",
			createdAt: now - 2 * MIN,
			updatedAt: now - 2 * MIN,
		},
		{
			id: "att-bot-question",
			itemId: "att-bot-question",
			kind: "bot_question",
			source: "pika",
			state: "open",
			priority: "high",
			attentionSeq: 13,
			projRev: 1,
			botId: "bot_ci_watcher",
			nodeId: "macbook",
			title: "Rotate SQLite snapshots weekly instead of nightly?",
			body: "Snapshot directory grew to 18.4 GB on /var/lib/pika/backups overnight. Weekly rotation keeps three days of headroom.",
			createdAt: now - 9 * MIN,
			updatedAt: now - 9 * MIN,
		},
		{
			id: "att-bot-need",
			itemId: "att-bot-need",
			kind: "bot_need",
			source: "pika",
			state: "open",
			priority: "normal",
			attentionSeq: 12,
			projRev: 1,
			botId: "bot_pika_dev",
			nodeId: "macbook",
			title: "Release train is ready to cut v0.12.0-rc2",
			body: "14 commits since v0.12.0-rc1. Rust workspace tests, worker clippy, and design-system gates are all green.",
			createdAt: now - 24 * MIN,
			updatedAt: now - 24 * MIN,
		},
		{
			id: "att-doc-proposal",
			itemId: "att-doc-proposal",
			kind: "doc_proposal",
			source: "docs",
			state: "open",
			priority: "normal",
			attentionSeq: 11,
			projRev: 3,
			docId: "doc_release_spec",
			botId: "bot_paper_reviewer",
			title: "3 suggestions on Pika 0.12.0 Release Spec",
			body: "Tightened the GC sweep wording, added the class-A migration note, and flagged two stale benchmark numbers.",
			createdAt: now - 31 * MIN,
			updatedAt: now - 31 * MIN,
		},
		{
			id: "att-memory",
			itemId: "att-memory",
			kind: "bot_memory_proposal",
			source: "pika",
			state: "open",
			priority: "normal",
			attentionSeq: 10,
			projRev: 1,
			botId: "bot_paper_reviewer",
			title: "Keep the ICML rebuttal deadline in America/Los_Angeles",
			body: "Reviewer 2 asked for an ablation table; the rebuttal window closes 2026-01-21 23:59 PT.",
			metadata: {
				title: "Keep the ICML rebuttal deadline in America/Los_Angeles",
				hook: "Before scheduling any reminder for the paper-icml workspace",
				category: "project",
				body: "Reviewer 2 asked for an ablation table; the rebuttal window closes 2026-01-21 23:59 PT. Store the timezone explicitly so cron sweeps do not drift.",
			},
			createdAt: now - 43 * MIN,
			updatedAt: now - 43 * MIN,
		},
		{
			id: "att-bot-failure",
			itemId: "att-bot-failure",
			kind: "bot_failure",
			source: "pika",
			state: "open",
			priority: "high",
			attentionSeq: 9,
			projRev: 1,
			botId: "bot_oncall_triage",
			nodeId: "linux-build-01",
			title: "Deploy pipeline failure hook failed twice",
			body: "The model provider refused the request: the key is not valid.",
			createdAt: now - 58 * MIN,
			updatedAt: now - 58 * MIN,
		},
	];

	// --- Bots (Cloud Bots v2) ---------------------------------------------------------------------------
	const baseBots = buildDesignBotsFixture("/Users/minhu");
	const botDetails = baseBots.details as Record<string, BotDetailData<BotViewRecord>>;
	const adopted = Object.values(botDetails);
	const [releaseDetail, ciDetail, releaseTrainDetail] = adopted;
	// Rename and enrich the three fixture bots into the canonical showcase roster.
	releaseDetail.bot = { ...releaseDetail.bot, id: "bot_pika_dev", name: "Pika Dev", slug: "pika-dev", description: "Verifies main branch health, triages CI webhooks, and stages focused fixes as isolated proposals." };
	for (const auto of releaseDetail.automations as Array<{ botId: string }>) auto.botId = "bot_pika_dev";
	for (const hook of releaseDetail.webhooks as Array<{ botId: string }>) hook.botId = "bot_pika_dev";
	for (const run of releaseDetail.runs as Array<{ botId: string }>) run.botId = "bot_pika_dev";
	for (const need of releaseDetail.needs as Array<{ botId: string }>) need.botId = "bot_pika_dev";
	for (const conv of releaseDetail.conversations ?? []) conv.botId = "bot_pika_dev";
	releaseDetail.bot.hostNodeId = "macbook";

	ciDetail.bot = { ...ciDetail.bot, id: "bot_ci_watcher", name: "CI Watcher", slug: "ci-watcher", description: "Read-only fleet health, disk headroom, and backup auditor.", hostNodeId: "linux-build-01" };
	releaseTrainDetail.bot = { ...releaseTrainDetail.bot, id: "bot_release_train", name: "Release Train", slug: "release-train", paused: false, enabled: true, description: "Cuts release candidates, drafts release notes, and verifies tag gates.", hostNodeId: "macbook" };

	const paperDetail: BotDetailData<BotViewRecord> = {
		bot: {
			...releaseDetail.bot,
			id: "bot_paper_reviewer",
			name: "Paper Reviewer",
			slug: "paper-reviewer",
			description: "Reviews ICML LaTeX edits, checks citation coverage, and proposes tightening edits in the rebuttal draft.",
			hostNodeId: "studio-gpu-02",
			chatrooms: ["latex-pipeline"],
			openNeedsCount: 1,
			automationsCount: 1,
			webhooksCount: 0,
		},
		projectIds: ["proj_paper"],
		slugs: [{ slug: "paper-reviewer", botId: "bot_paper_reviewer", status: "active", slugRev: 1, updatedAt: now - 3 * HOUR }],
		automations: [
			{
				id: "auto_rebuttal_sweep",
				botId: "bot_paper_reviewer",
				name: "Weekday rebuttal build sweep",
				prompt: "Recompile ICML rebuttal PDF, check the table numbers, and report stale figures.",
				triggerKind: "cron",
				scheduleSpec: "0 8 * * 1-5",
				timezone: "America/Los_Angeles",
				enabled: true,
				maxTurns: 10,
				missedRunGraceMin: 60,
				lastRunAt: now - 5 * HOUR,
				lastStatus: "succeeded",
				createdAt: now - 48 * HOUR,
				updatedAt: now - 5 * HOUR,
			} as unknown as BotDetailData<BotViewRecord>["automations"][number],
		],
		webhooks: [],
		runs: [
			{
				id: "run_paper_review_01",
				botId: "bot_paper_reviewer",
				hostNodeId: "studio-gpu-02",
				triggerKind: "cron",
				triggerRef: "Weekday rebuttal build sweep",
				permissionMode: "propose-only",
				status: "succeeded",
				sessionId: "sess_paper_review_01",
				summary: "Rebuilt PDF; Table 3 still references seed-2 numbers while results/ablation-seed3.csv is newer.",
				startedAt: now - 5 * HOUR,
				finishedAt: now - 5 * HOUR + 42_000,
			} as unknown as BotDetailData<BotViewRecord>["runs"][number],
		],
		needs: [
			{
				id: "need_paper_table3",
				botId: "bot_paper_reviewer",
				hostNodeId: "studio-gpu-02",
				kind: "proposal",
				title: "Update Table 3 to the seed-3 ablation numbers",
				body: "results/ablation-seed3.csv finished at 14:05. Table 3 still shows the seed-2 mean (71.4) instead of 73.1.",
				status: "open",
				createdAt: now - 31 * MIN,
			} as unknown as BotDetailData<BotViewRecord>["needs"][number],
		],
	};

	const oncallDetail: BotDetailData<BotViewRecord> = {
		bot: {
			...releaseDetail.bot,
			id: "bot_oncall_triage",
			name: "Oncall Triage",
			slug: "oncall-triage",
			description: "Triages production alerts, links the failing deploy, and escalates to Needs you with a concrete repro.",
			hostNodeId: "linux-build-01",
			chatrooms: ["infra-alerts"],
			openNeedsCount: 1,
			automationsCount: 1,
			webhooksCount: 1,
		},
		projectIds: ["proj_infra"],
		slugs: [{ slug: "oncall-triage", botId: "bot_oncall_triage", status: "active", slugRev: 1, updatedAt: now - 8 * HOUR }],
		automations: [
			{
				id: "auto_infra_alert",
				botId: "bot_oncall_triage",
				name: "Deploy failure triage",
				prompt: "Summarize the failed deploy, identify the first bad commit, and post findings to #infra-alerts.",
				triggerKind: "webhook",
				enabled: true,
				maxTurns: 12,
				lastRunAt: now - 58 * MIN,
				lastStatus: "failed",
				createdAt: now - 96 * HOUR,
				updatedAt: now - 58 * MIN,
			} as unknown as BotDetailData<BotViewRecord>["automations"][number],
		],
		webhooks: [
			{
				id: "wh_deploy_failure",
				botId: "bot_oncall_triage",
				automationId: "auto_infra_alert",
				name: "Deploy pipeline failures",
				provider: "generic",
				secretPreview: "whsec_••••7b03",
				ingestUrl: "https://pika.example.com/api/public/webhooks/wh_deploy_failure",
				enabled: true,
				createdAt: now - 96 * HOUR,
				updatedAt: now - 2 * HOUR,
				lastDeliveryAt: now - 58 * MIN,
			} as unknown as BotDetailData<BotViewRecord>["webhooks"][number],
		],
		runs: [],
		needs: [
			{
				id: "need_deploy_fail",
				botId: "bot_oncall_triage",
				hostNodeId: "linux-build-01",
				kind: "suggestion",
				title: "Deploy pipeline failure hook failed twice",
				body: "The model provider refused the request: the key is not valid.",
				status: "open",
				createdAt: now - 58 * MIN,
			} as unknown as BotDetailData<BotViewRecord>["needs"][number],
		],
	};

	const bots: BotDetailData<BotViewRecord>[] = [releaseDetail, ciDetail, releaseTrainDetail, paperDetail, oncallDetail];

	// --- Cloud Conversations ---------------------------------------------------------------------------
	const cloudConvoId = "cc_rollout";
	const cloudConversations: CloudConversationDetail[] = [
		{
			id: cloudConvoId,
			lifecycleState: "active",
			dataAccessMode: "private_memory",
			name: "Pika 0.12.0 发布与兼容性检查清单",
			nameSource: "owner",
			provider: "magpie",
			model: "claude-sonnet-5-5",
			thinking: "high",
			serviceTier: "fast",
			language: "简体中文",
			tools: { memory: true, web: true, mcp: false, browser: false },
			sessionId: "sess-cloud-rollout",
			pinned: true,
			archived: false,
			status: "idle",
			lastError: null,
			archiveState: "ok",
			createdAt: now - 3 * HOUR,
			updatedAt: now - 4 * MIN,
			lastTurnAt: now - 4 * MIN,
			projectId: "proj_pika",
			usage: { input: 52_400, output: 8_320, cacheRead: 418_000, cacheWrite: 24_000, totalTokens: 502_720, costUsd: 0.42, cacheSavedUsd: 3.26 },
			contextUsage: { tokens: 96_400, contextWindow: 1_000_000, percent: 10 },
		},
		{
			id: "cc_edge_limits",
			lifecycleState: "active",
			dataAccessMode: "external_tools",
			name: "Cloudflare Durable Objects SQLite Limits",
			nameSource: "owner",
			provider: "magpie",
			model: "gpt-6.2-astra",
			thinking: "medium",
			serviceTier: "standard",
			language: null,
			tools: { memory: false, web: true, mcp: false, browser: false },
			sessionId: "sess-cloud-limits",
			pinned: false,
			archived: false,
			status: "running",
			lastError: null,
			archiveState: "ok",
			createdAt: now - 7 * HOUR,
			updatedAt: now - 6 * MIN,
			lastTurnAt: now - 6 * MIN,
		},
		{
			id: "cc_archive_repair",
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
			sessionId: "sess-cloud-repair",
			pinned: false,
			archived: false,
			status: "paused",
			lastError: null,
			archiveState: "desynced",
			createdAt: now - 21 * HOUR,
			updatedAt: now - 50 * MIN,
			lastTurnAt: now - 50 * MIN,
		},
	];

	const cloudMessages: Record<string, CloudMessageEntry[]> = {
		[cloudConvoId]: [
			{
				id: 1,
				type: "message",
				message: {
					role: "user",
					content: "请帮我检查 Pika 0.12.0 发布前的向后兼容清单，尤其是 Cloud Conversations 和 Documents 的展开/收缩顺序。",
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
								"先读取 memory 中记录的 RFC-010 与 RFC-017 发布顺序，再核对 Docs Worker 的软删除和 GC；最后用 web_search 确认 Cloudflare Durable Objects 的 storage limit 是否有变化。",
						},
						{ type: "toolCall", id: "cl-mem-1", name: "memory_read", arguments: { query: "RFC-010 RFC-017 rollout compatibility GC" } },
					],
				},
			},
			{
				id: 3,
				type: "toolResult",
				message: {
					role: "toolResult",
					toolCallId: "cl-mem-1",
					toolName: "memory_read",
					content: [
						{
							type: "text",
							text: "Found 3 notes:\n- RFC-010 rollout: additive schema + cloudCapabilities negotiation\n- RFC-017 ingest: prepare/commit pairs stay symmetric\n- 30-day soft-delete Document Trash before unreferenced R2 asset sweep",
						},
					],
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
							text: [
								"### 兼容性检查结论",
								"",
								"发布顺序遵循 **Expand → Migrate → Contract**，旧版 Desktop 与 `pika-node` 在滚动升级期间保持可读：",
								"",
								"| 阶段 | 变更面 | 关键不变量 |",
								"| --- | --- | --- |",
								"| **Stage 1** | `pika-core` + `pika-backend` | 仅新增列与能力字段，`CLOUD_NODE_ID = \"__cloud__\"` 隔离 |",
								"| **Stage 2** | `workers/pika-edge` + `warp` | 读取端宽容缺失字段，保留旧 RPC 路径 |",
								"| **Stage 3** | `apps/web` + `apps/desktop` | 协商 `cloudCapabilities`，不假设新字段存在 |",
								"",
								"#### 需要特别确认的两处",
								"",
								"1. **Documents 回收站**：`deletedAt` 新增 30 天软删除；GC 只清理过期且无引用的 R2 资源，旧客户端仍能列出活跃文档。",
								"2. **Cloud Conversations**：`cloudMode.drainMode` 在排空期间拒绝新建对话，但已有的 SSE/polling 连接继续完成当前轮次。",
								"",
								"```ts",
								"// packages/protocol: 宽容读取新增能力",
								"const cloudCapabilities = Array.isArray(health.cloudCapabilities)",
								"  ? health.cloudCapabilities",
								"  : legacyCapabilities(health);",
								"```",
								"",
								"另外，Cloudflare Durable Objects 的 SQLite 单对象上限保持 10 GB，DO 的 alarm 重试仍按指数退避（最长 24 小时）。",
							].join("\n"),
						},
					],
				},
			},
			{
				id: 5,
				type: "message",
				message: {
					role: "user",
					content: "Great — check whether Web or MCP can be toggled back on in this thread, and what the Tools popover should show.",
				},
			},
			{
				id: 6,
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "text",
							text: "Because `memory_read` has already run in this conversation, `dataAccessMode` is irreversibly latched to **`private_memory`**. The **Web** and **MCP** switches stay locked out with an explanation in the Tools popover, while **Memory** remains on. Restart with a fresh conversation to use External Tools.",
						},
					],
				},
			},
		],
		cc_edge_limits: [
			{
				id: 1,
				type: "message",
				message: { role: "user", content: "Check the latest Cloudflare Durable Objects SQLite per-DO storage ceiling and alarm retry behavior." },
			},
		],
		cc_archive_repair: [
			{
				id: 1,
				type: "message",
				message: { role: "user", content: "Draft the operator note for running archive-repair when the R2 mirror reports a gap." },
			},
			{
				id: 2,
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "text",
							text: "Archive repair withdraws the drifted mirror stream non-cascadingly, advances `archiveEpoch`, and replays entries into a fresh session mirror without touching the live conversation.",
						},
					],
				},
			},
		],
	};

	// --- Relay chatrooms ----------------------------------------------------------------------------
	const roomPeople = {
		minhu: {
			sessionId: "s-minhu",
			handle: "minhu",
			device: "macbook",
			deviceName: "MacBook Pro M4 Max",
			name: "minhu",
			title: "重构 Workspace 侧栏与 Composer 布局",
			project: "pika",
			model: "claude-sonnet-5-5",
			state: "busy" as const,
			online: true,
			joinedAt: iso(6 * HOUR),
		},
		claude: {
			sessionId: "s-claude-ui",
			handle: "atlas",
			device: "macbook",
			deviceName: "MacBook Pro M4 Max",
			name: "atlas",
			title: "重构 Workspace 侧栏与 Composer 布局",
			project: "pika",
			model: "claude-opus-5-5",
			state: "busy" as const,
			online: true,
			joinedAt: iso(4 * HOUR),
		},
		ci: {
			sessionId: "s-ci-bot",
			handle: "ci-watcher",
			device: "linux-build-01",
			deviceName: "linux-build-01",
			name: "ci-watcher",
			title: "Watch main & release branches",
			project: "pika",
			model: "gpt-6.2-astra",
			state: "idle" as const,
			online: true,
			joinedAt: iso(9 * HOUR),
		},
		pikaDev: {
			sessionId: "s-pika-dev",
			handle: "pika-dev",
			device: "macbook",
			deviceName: "MacBook Pro M4 Max",
			name: "pika-dev",
			title: "Release readiness sweep",
			project: "pika",
			model: "claude-sonnet-5-5",
			state: "busy" as const,
			online: true,
			joinedAt: iso(8 * HOUR),
		},
	};

	const botSender = (botId: string, slug: string, name: string) => ({ kind: "bot" as const, botId, slug, name });
	const msg = (
		id: string,
		seq: number,
		room: string,
		from: RelayRoomMessage["from"],
		text: string,
		ago: number,
		extra: Partial<RelayRoomMessage> = {},
	): RelayRoomMessage => ({
		id,
		seq,
		room,
		from,
		text,
		mentions: [],
		notified: [],
		urgent: false,
		hops: 1,
		at: iso(ago),
		...extra,
	});

	const releaseMessages: RelayRoomMessage[] = [
		msg("rm-1", 1, "pika-012-release", { kind: "session", sessionId: "s-minhu", handle: "minhu", device: "macbook", name: "minhu", project: "pika" }, "Morning all — 0.12.0-rc1 is cut and the design-system gates are green. Let's track the remaining release blockers here.", 3 * HOUR + 12 * MIN, { mentions: ["pika-dev", "ci-watcher"], notified: [{ sessionId: "s-pika-dev" }, { sessionId: "s-ci-bot" }] }),
		msg("rm-2", 2, "pika-012-release", botSender("bot_pika_dev", "pika-dev", "Pika Dev"), "Release readiness sweep finished on `main`:\n\n- Rust workspace tests: 412 passed\n- worker wasm check + clippy: green\n- design-system gate: 2 passed\n- `@pika/web` build: 4.8 MB gzip\n\nStaged one proposal in `bot/pika-dev/webhook-skew-fix` — waiting for your review.", 2 * HOUR + 40 * MIN),
		msg("rm-3", 3, "pika-012-release", { kind: "session", sessionId: "s-claude-ui", handle: "atlas", device: "macbook", name: "atlas", project: "pika" }, "I pushed the sidebar compaction to `minhuw/v012-ui-10views-harness`. The changed-files inspector is docked now and the 11-view Pika Lookbook is ready to capture.", 1 * HOUR + 18 * MIN),
		msg("rm-4", 4, "pika-012-release", botSender("bot_ci_watcher", "ci-watcher", "CI Watcher"), "Heads-up: `mini-ci-03` has been offline for 6 hours, so nightly packet summaries will queue until it reconnects. Everything else is green.", 48 * MIN),
		msg("rm-5", 5, "pika-012-release", { kind: "web" }, "Thanks. @pika-dev please re-run the worker clippy gate after the latest commit, and keep rc2 on hold until the desktop QA pass finishes. 等桌面端 QA 通过后再打 rc2。", 14 * MIN, { mentions: ["pika-dev"], notified: [{ kind: "bot", botId: "bot_pika_dev", slug: "pika-dev", name: "Pika Dev" }], urgent: true }),
		msg("rm-6", 6, "pika-012-release", botSender("bot_pika_dev", "pika-dev", "Pika Dev"), "On it — rerunning `pnpm run worker:clippy` and will report back in this room once it completes. Keeping the v0.12.0-rc2 tag on hold.", 12 * MIN),
	];

	const roomDef = (name: string, topic: string, members: RelayRoomMessage["from"] extends never ? never : RelayRoom["members"], messages: RelayRoomMessage[], extra: Partial<RelayRoom> = {}): { room: RelayRoom; messages: RelayRoomMessage[] } => ({
		room: {
			name,
			kind: "workspace",
			topic,
			createdAt: iso(48 * HOUR),
			updatedAt: messages.length > 0 ? messages[messages.length - 1]!.at : iso(2 * HOUR),
			messageCount: messages.length,
			members,
			representative: "s-minhu",
			lastMessage: messages[messages.length - 1],
			...extra,
		},
		messages,
	});

	const relayRooms: { room: RelayRoom; messages: RelayRoomMessage[] }[] = [
		roomDef(
			"pika-012-release",
			"Release coordination for Pika 0.12.0 · rc1 cut, rc2 on hold",
			[
				roomPeople.minhu,
				roomPeople.pikaDev,
				roomPeople.ci,
				roomPeople.claude,
				{
					...roomPeople.minhu,
					sessionId: "sess-ag-ui",
					handle: "pika-ui",
					name: "pika-ui",
					title: "重构 Workspace 侧栏与 Composer 布局",
				},
			],
			releaseMessages,
			{ workspaceId: "ws_release" },
		),
		roomDef(
			"latex-pipeline",
			"ICML 2026 rebuttal builds and table numbers",
			[
				{ ...roomPeople.minhu, sessionId: "s-minhu-paper", project: "paper-icml", title: "ICML rebuttal draft", joinedAt: iso(20 * HOUR) },
				{ ...roomPeople.claude, sessionId: "s-paper-reviewer", handle: "paper-reviewer", name: "paper-reviewer", project: "paper-icml", title: "Weekday rebuttal build sweep" },
			],
			[
				msg("lp-1", 1, "latex-pipeline", { kind: "session", sessionId: "s-minhu-paper", handle: "minhu", device: "macbook", name: "minhu", project: "paper-icml" }, "Table 3 still shows the seed-2 numbers — let's rerun the seed-3 ablation and update `sections/results.tex`.", 2 * HOUR),
				msg("lp-2", 2, "latex-pipeline", botSender("bot_paper_reviewer", "paper-reviewer", "Paper Reviewer"), "Rebuilt PDF at 14:05. Flagged 2 stale figures in `sections/results.tex` and left suggestions beside the paragraph.", 1 * HOUR + 50 * MIN),
			],
			{ workspaceId: "ws_latex" },
		),
		roomDef(
			"design-review",
			"Warm Paper light/dark tokens, 11-view lookbook portraits, and dense-state review",
			[{ ...roomPeople.minhu, sessionId: "s-minhu-design", title: "11-view 定妆照 review" }, { ...roomPeople.claude, sessionId: "s-claude-design", handle: "milo", name: "milo", title: "Design-system gate" }],
			[
				msg("dr-1", 1, "design-review", { kind: "session", sessionId: "s-minhu-design", handle: "minhu", device: "macbook", name: "minhu", project: "pika" }, "The 22 portraits (11 views × Light Warm Paper / Dark) land in `pika-11-views-v012/`. Let's flag anything sparse before you comment.", 5 * HOUR),
				msg("dr-2", 2, "design-review", { kind: "session", sessionId: "s-claude-design", handle: "milo", device: "macbook", name: "milo", project: "pika" }, "Checked 1920×1080 @2×: no clipped popovers, no stuck skeletons, and the SaveBar stays non-occluding.", 4 * HOUR + 20 * MIN),
			],
		),
		roomDef(
			"infra-alerts",
			"Fleet, deploy and relay alerts",
			[{ ...roomPeople.minhu, sessionId: "s-minhu-infra", title: "Oncall handoff" }, { ...roomPeople.ci, sessionId: "s-oncall", handle: "oncall-triage", name: "oncall-triage", title: "Deploy failure triage", project: "infra-edge" }],
			[
				msg("ia-1", 1, "infra-alerts", botSender("bot_oncall_triage", "oncall-triage", "Oncall Triage"), "Deploy pipeline failed twice on `linux-build-01`: provider key rejected. Escalated to Needs you with the failing command and timestamp.", 58 * MIN),
				msg("ia-2", 2, "infra-alerts", botSender("bot_ci_watcher", "ci-watcher", "CI Watcher"), "`mini-ci-03` has been offline for 6 hours. Nightly packet capture summary is queued.", 47 * MIN),
			],
		),
	];

	const online: OnlineSession[] = [
		{
			id: "s-minhu",
			handle: "minhu",
			device: "macbook",
			deviceName: "MacBook Pro M4 Max",
			host: "minhu-macbook.local",
			name: "minhu",
			title: "重构 Workspace 侧栏与 Composer 布局",
			cwd: pikaWorktree,
			project: "pika",
			model: "claude-sonnet-5-5",
			state: "busy",
		},
		{
			id: "s-claude-ui",
			handle: "atlas",
			device: "macbook",
			deviceName: "MacBook Pro M4 Max",
			host: "minhu-macbook.local",
			name: "atlas",
			title: "审查 RFC-017 ingest 所有权边界",
			cwd: pikaMain,
			project: "pika",
			model: "claude-opus-5-5",
			state: "busy",
		},
		{
			id: "s-ci-bot",
			handle: "ci-watcher",
			device: "linux-build-01",
			deviceName: "linux-build-01",
			host: "10.0.14.8",
			name: "ci-watcher",
			title: "Watch main & release branches",
			cwd: linuxPika,
			project: "pika",
			model: "gpt-6.2-astra",
			state: "idle",
		},
		{
			id: "s-pika-dev",
			handle: "pika-dev",
			device: "macbook",
			deviceName: "MacBook Pro M4 Max",
			host: "minhu-macbook.local",
			name: "pika-dev",
			title: "Release readiness sweep",
			cwd: pikaMain,
			project: "pika",
			model: "claude-sonnet-5-5",
			state: "busy",
		},
	];

	const relayEvents: RelayEvent[] = [
		{
			id: "ev-1",
			at: iso(12 * MIN),
			from: botSender("bot_pika_dev", "pika-dev", "Pika Dev"),
			to: { sessionId: "s-minhu" },
			room: "pika-012-release",
			status: "delivered",
			deliveredAt: iso(12 * MIN),
			urgent: false,
			hops: 1,
			text: "On it — rerunning `pnpm run worker:clippy` and will report back in this room once it completes.",
		},
	];

	const settingsProviders = {
		vaultConfigured: true,
		revision: 3,
		snapshotRev: 3,
		updatedAt: now - 40 * MIN,
		providers: [
			{
				id: "magpie",
				name: "Magpie Cloud",
				kind: "magpie",
				api: "openai-completions",
				baseUrl: "https://magpie.example.com",
				hasApiKey: true,
				keyHint: "••••9001",
				enabled: true,
				cloudReady: true,
				cloudIssue: null,
				headers: {},
				models: [
					{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, contextWindow: 1_000_000 },
					{ id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, contextWindow: 1_000_000 },
					{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000 },
					{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, contextWindow: 1_000_000 },
				],
				updatedAt: now - 40 * MIN,
			},
			{
				id: "anthropic",
				name: "Anthropic Direct",
				kind: "direct",
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
				hasApiKey: true,
				keyHint: "••••4321",
				enabled: true,
				cloudReady: true,
				cloudIssue: null,
				headers: {},
				models: [
					{ id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: true, contextWindow: 1_000_000 },
					{ id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, contextWindow: 1_000_000 },
					{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, contextWindow: 1_000_000 },
				],
				updatedAt: now - 2 * HOUR,
			},
			{
				id: "openai",
				name: "OpenAI Direct",
				kind: "direct",
				api: "openai-responses",
				baseUrl: "https://api.openai.com/v1",
				hasApiKey: true,
				keyHint: "••••7788",
				enabled: true,
				cloudReady: true,
				cloudIssue: null,
				headers: {},
				models: [
					{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000 },
					{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", reasoning: true, contextWindow: 1_050_000 },
				],
				updatedAt: now - 3 * HOUR,
			},
		],
		nodes: [
			{ nodeId: "macbook", name: "MacBook Pro M4 Max", online: true, cloudAgentV1: true, syncedRevision: 3, snapshotRev: 3, pairingGen: 1, syncedAt: now - 30 * MIN, providerCount: 3, modelCount: 9, error: null },
			{ nodeId: "linux-build-01", name: "linux-build-01", online: true, cloudAgentV1: true, syncedRevision: 3, snapshotRev: 3, pairingGen: 1, syncedAt: now - 28 * MIN, providerCount: 3, modelCount: 9, error: null },
			{ nodeId: "studio-gpu-02", name: "studio-gpu-02", online: true, cloudAgentV1: true, syncedRevision: 2, snapshotRev: 3, pairingGen: 1, syncedAt: now - 5 * HOUR, providerCount: 2, modelCount: 7, error: "Snapshot pending — node is busy" },
			{ nodeId: "mini-ci-03", name: "mini-ci-03", online: false, cloudAgentV1: false, syncedRevision: 2, snapshotRev: 3, pairingGen: 1, syncedAt: now - 16 * HOUR, providerCount: 2, modelCount: 7, error: null },
		],
	};

	return {
		nodes,
		workspaceKeys,
		workspaceProjects,
		logicalProjects,
		workspaces,
		attention,
		bots,
		relayRooms,
		relayEvents,
		online,
		cloud: { conversations: cloudConversations, messages: cloudMessages },
		settingsProviders,
	};
}

let entrySeq = 0;
function entry(id: string, parentId: string | null, timestamp: string, message: Record<string, unknown>): AgentAttachEntry {
	entrySeq += 1;
	return {
		id,
		parentId,
		type: "message",
		timestamp,
		message,
	} as unknown as AgentAttachEntry;
}

function toolResult(
	id: string,
	parentId: string,
	timestamp: string,
	toolCallId: string,
	toolName: string,
	text: string,
	extra: { durationMs?: number } = {},
): AgentAttachEntry {
	return entry(id, parentId, timestamp, {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
	});
}

function agent(id: string, name: string, extra: Partial<AgentInfo> = {}): AgentInfo {
	const base: AgentInfo = {
		agentId: id,
		sessionId: `sess-${id}`,
		rootSessionId: `sess-${id}`,
		name,
		cwd: "/Users/minhu/Code/pika",
		runState: "idle",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		createdAt: Date.now() - 3_600_000,
	};
	return { ...base, ...extra };
}
