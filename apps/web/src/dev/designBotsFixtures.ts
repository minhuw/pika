import type { BotConversationSummary, BotItemDetail, BotItemSummary, CloudBotAutomation } from "../lib/api";
import type { CloudConversationDetail, CloudMessageEntry } from "../lib/cloud";
import type { BotPauseDrainStatus } from "../lib/types";
import type { AgentThreadState } from "../nodes/client";
import type { AgentInfo, AttentionItem, BotNeedRecord, BotWebhookDeliveryRecord } from "../nodes/contract";
import type { BotDetailData, BotViewRecord } from "../nodes/workspace/BotsView";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const PIKA_DEV = "bot_pika_dev";
const CI_WATCHER = "bot_ci_watcher";
const RELEASE_TRAIN = "bot_release_train";
const PAPER_REVIEWER = "bot_paper_reviewer";
const ONCALL_TRIAGE = "bot_oncall_triage";

const HOME_CHAT = "cc_dev_home";
const PIN_BIOME_CHAT = "cc_dev_pin_biome";
const MAIN_PUSH_HOOK = "wh_gh_main_push";
const MODEL = "claude-sonnet-5-5";
/** Below the server that shows it, so it is a link into the app. */
const RELEASE_NOTES_URL = "/workspace/documents/doc_Rs8pLm2QxV5tYb9KdN3wHc";

export interface DesignBotsFixture {
	/** By Bot id, in the server's order (oldest first). */
	details: Record<string, BotDetailData>;
	deliveriesByWebhook: Record<string, BotWebhookDeliveryRecord[]>;
	/** The agents that Pika Dev's home chat waits for. */
	botAgents: readonly AgentInfo[];
	/** Agents controlled by Pika Dev on an offline machine (`gpu-dev`). */
	offlineBotAgents: readonly AgentInfo[];
	botThreads: ReadonlyMap<string, AgentThreadState>;
	/** The open items of all Bots, as the live feed sends them. Each Bot's needs and count come from here. */
	attention: readonly AttentionItem[];
	/** Closed questions still reachable through `GET /api/v1/attention/:id` (e.g. earlier questions in a chat). */
	closedAttention?: readonly AttentionItem[];
	conversations: readonly CloudConversationDetail[];
	messages: Readonly<Record<string, CloudMessageEntry[]>>;
	/** Bot items keyed by Bot id (`bot_release_train` intentionally has none, so it shows `Recent`). */
	itemsByBot: Readonly<Record<string, readonly BotItemDetail[]>>;
}

const PIKA_DEV_SOUL = `# Pika Dev

You look after the Pika monorepo.

## Responsibilities
- Watch pushes to main, release tags, and nightly build health.
- Run lint, typecheck, the design gates, and Rust clippy before you suggest a tag.
- Never push or merge. Prepare fixes in isolated worktrees and ask when a person has to decide.

## Voice
Short and factual. Failing commands, commit hashes, and diffs first.`;

const CI_WATCHER_SOUL = `# CI Watcher

Check node heartbeats, disk headroom, and backup freshness. Never change files or restart processes. Report the host, the number, and the command that shows it.`;

const RELEASE_TRAIN_SOUL = `# Release Train

Cut release candidates, draft the notes, and check the tag gates. Hold a tag while anything on the checklist is open.`;

const PAPER_REVIEWER_SOUL = `# Paper Reviewer

Review LaTeX edits, check citations and table numbers against the results, and propose tighter wording. Do not edit the text directly.`;

const ONCALL_TRIAGE_SOUL = `# Oncall Triage

Read production alerts, find the deploy that caused them, and hand over with a command that reproduces the failure.`;

/** The next time this clock shows `hour`, so that a schedule always reads `9 AM` and never a weekday. */
function nextAtHour(now: number, hour: number): number {
	const next = new Date(now);
	next.setHours(hour, 0, 0, 0);
	if (next.getTime() <= now) next.setDate(next.getDate() + 1);
	return next.getTime();
}

function botRecord(
	now: number,
	overrides: Pick<BotViewRecord, "id" | "slug" | "name" | "description" | "soulMd"> & Partial<BotViewRecord> & { ageDays: number },
): BotViewRecord {
	const { ageDays, ...rest } = overrides;
	return {
		botId: rest.id,
		preset: "proposer",
		permissionMode: "propose-only",
		enabled: true,
		paused: false,
		botEpoch: 1,
		hostGeneration: 1,
		revision: 1,
		defaultModel: MODEL,
		defaultThinking: "high",
		budgetPeriod: "monthly",
		blockUnpricedModels: false,
		createdAt: now - ageDays * DAY,
		updatedAt: now - 2 * DAY,
		...rest,
	};
}

/** A Bot's conversation as the server sends it. `ago` is the time since its last turn. */
function conversation(
	now: number,
	overrides: Partial<CloudConversationDetail> & { id: string; botId: string; name: string; ago: number },
): CloudConversationDetail {
	const { ago, ...rest } = overrides;
	return {
		lifecycleState: "active",
		dataAccessMode: "unrestricted",
		nameSource: "auto",
		provider: "magpie",
		model: MODEL,
		thinking: "high",
		serviceTier: "standard",
		language: null,
		tools: { memory: true, web: true, mcp: true, browser: false },
		sessionId: `sess_${rest.id}`,
		pinned: false,
		archived: false,
		status: "idle",
		lastError: null,
		archiveState: "ok",
		createdAt: now - ago - 3 * MINUTE,
		updatedAt: now - ago,
		lastTurnAt: now - ago,
		projectId: null,
		ownerKind: "bot_persistent",
		trustClass: "owner_trusted",
		logicalKey: null,
		...rest,
	};
}

function automation(
	now: number,
	overrides: Pick<CloudBotAutomation, "id" | "botId" | "name" | "prompt" | "triggerKind" | "scheduleSpec"> & Partial<CloudBotAutomation>,
): CloudBotAutomation {
	return {
		timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		projectId: null,
		conversationMode: "fresh",
		overlapPolicy: "skip",
		maxTurns: 12,
		enabled: true,
		revoked: false,
		missedRunGraceMin: 60,
		scheduleRev: 1,
		nextRunAt: null,
		lastConvId: null,
		lastStatus: null,
		createdAt: now - 20 * DAY,
		updatedAt: now - 2 * DAY,
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// The home chat of Pika Dev
// ---------------------------------------------------------------------------

interface ToolStep {
	/** Seconds after the owner's message at which the call starts, and at which its result is there. */
	from: number;
	to: number;
	name: string;
	args: Record<string, unknown>;
	result: string;
	thinking?: string;
}

/**
 * One turn: the owner's message, a call and a result for each step, the answer. The first call starts with the message
 * and the answer comes with the last result, so the work took exactly until the last `to`.
 */
function turn(firstId: number, startedAt: number, message: string, steps: readonly ToolStep[], answer: string): CloudMessageEntry[] {
	const entries: CloudMessageEntry[] = [];
	const push = (at: number, body: Record<string, unknown>) => {
		const timestamp = startedAt + at * SECOND;
		entries.push({ id: firstId + entries.length, type: "message", timestamp, message: { ...body, timestamp } });
	};
	push(0, { role: "user", content: message });
	for (const step of steps) {
		const callId = `call_${firstId + entries.length}`;
		push(step.from, {
			role: "assistant",
			model: MODEL,
			content: [
				...(step.thinking ? [{ type: "thinking", thinking: step.thinking }] : []),
				{ type: "toolCall", id: callId, name: step.name, arguments: step.args },
			],
		});
		push(step.to, {
			role: "toolResult",
			toolCallId: callId,
			toolName: step.name,
			isError: false,
			content: [{ type: "text", text: step.result }],
		});
	}
	push(steps.at(-1)?.to ?? 4, { role: "assistant", model: MODEL, content: [{ type: "text", text: answer }] });
	return entries;
}

const github = (toolName: string, args: Record<string, unknown>) => ({ serverId: "github", toolName, arguments: args });

function homeMessages(now: number): CloudMessageEntry[] {
	const ready = turn(
		1,
		now - 3 * HOUR,
		"Is rc2 ready for desktop QA?",
		[],
		[
			"Yes. Lint, typecheck and the design gates pass on `9a00a5a`.",
			"`rc2` built cleanly on both machines, and desktop QA has the link. I will watch main until they answer, and tell you here if it breaks.",
		].join("\n\n"),
	);
	const open = turn(
		ready.length + 1,
		now - 24 * MINUTE,
		"What is still open for 0.12?",
		[
			{
				from: 0,
				to: 7,
				thinking: "The 0.12 checklist, the state of main, and what desktop QA said. I start with main.",
				name: "cloud_mcp_call",
				args: github("list_workflow_runs", { repo: "pika-labs/pika", branch: "main", per_page: 5 }),
				result: "main · 3 of 5 runs failed\nworker-tests: replay_rejects_payload_older_than_300s",
			},
			{
				from: 8,
				to: 15,
				name: "cloud_mcp_call",
				args: github("list_issues", { repo: "pika-labs/pika", milestone: "0.12", state: "open" }),
				result: "#418 Stale cursor in split view\n#421 Slow first paint on Windows",
			},
			{
				from: 16,
				to: 21,
				name: "room_read",
				args: { room: "pika-012-release", limit: 20 },
				result: "minhu: keep rc2 on hold until the desktop QA pass finishes.",
			},
			{
				from: 23,
				to: 31,
				thinking: "QA has not answered. The release notes should already name both open issues.",
				name: "document_read",
				args: { documentId: "doc_Rs8pLm2QxV5tYb9KdN3wHc" },
				result: "Pika 0.12.0 Release Spec\nKnown issues: (empty)",
			},
			{
				from: 33,
				to: 41,
				name: "recall_search",
				args: { query: "desktop QA sign-off rc2" },
				result: "No sign-off found for v0.12.0-rc2.",
			},
			{
				from: 42,
				to: 44,
				name: "bot_ask",
				args: { questions: [{ question: "Should we hold rc2 until desktop QA signs off?", options: [{ label: "Hold rc2" }, { label: "Tag anyway" }] }] },
				result: JSON.stringify({ ok: true, itemId: "att-dev-earlier-question", state: "open" }),
			},
		],
		[
			"Three things, in this order:",
			[
				"1. **Main is red.** The replay test in `workers/pika-edge` has failed since this morning.",
				"2. **Desktop QA** has not signed off on `rc2` yet.",
				"3. **Release notes** do not list the known issues yet: the stale cursor in split view and the slow first paint on Windows.",
			].join("\n"),
		].join("\n\n"),
	);
	const fix = turn(
		ready.length + open.length + 1,
		now - 2 * MINUTE - 20 * SECOND - 85 * SECOND,
		"Fix main first, and don’t touch the release branch.\n发布说明里的已知问题也补上，先给我看再发。",
		[
			{
				from: 0,
				to: 8,
				thinking: "Main first. The log of the failing job shows which assertion broke.",
				name: "cloud_mcp_call",
				args: github("get_job_logs", { repo: "pika-labs/pika", job: "worker-tests", failed_only: true }),
				result: "assertion failed: verify(payload, now - 300_000).is_ok()\n  left: Err(Expired { age_ms: 301_004 })",
			},
			{
				from: 9,
				to: 16,
				name: "cloud_mcp_call",
				args: github("get_file_contents", { repo: "pika-labs/pika", path: "workers/pika-edge/tests/webhook_replay.rs" }),
				result: "let signed_at = clock.now_ms() - REPLAY_WINDOW_MS;",
			},
			{
				from: 17,
				to: 24,
				thinking: "The payload is signed exactly at the edge of the window. Did the clock change with the wrangler bump?",
				name: "recall_search",
				args: { query: "wrangler 4.61 test clock" },
				result: "wrangler 4.61: tests run with the real clock instead of a frozen one.",
			},
			{
				from: 26,
				to: 33,
				name: "document_read",
				args: { documentId: "doc_Rs8pLm2QxV5tYb9KdN3wHc" },
				result: "Pika 0.12.0 Release Spec\nKnown issues: (empty)",
			},
			{
				from: 35,
				to: 46,
				thinking: "主人要先看再发，所以只提交提案，不改正文。",
				name: "document_edit",
				args: { documentId: "doc_Rs8pLm2QxV5tYb9KdN3wHc", mode: "propose", summary: "补充已知问题：分屏时光标不同步，Windows 首次绘制较慢" },
				result: "proposed · 1 proposal",
			},
			{
				from: 48,
				to: 52,
				name: "node_list",
				args: {},
				result: "mac-studio · online · agents supported",
			},
			{
				from: 54,
				to: 65,
				name: "agent_spawn",
				args: { nodeId: "mac-studio", title: "Widen the replay window", worktree: "replay-window" },
				result: "started ag-replay-window",
			},
			{
				from: 66,
				to: 77,
				name: "agent_spawn",
				args: { nodeId: "mac-studio", title: "核对限流测试与重放窗口", worktree: "limiter-check" },
				result: "started ag-limiter-check",
			},
			{
				from: 79,
				to: 85,
				name: "agent_status",
				args: { agentIds: ["ag-replay-window", "ag-limiter-check"] },
				result: "2 running",
			},
			{
				from: 86,
				to: 88,
				name: "bot_ask",
				args: {
					questions: [
						{ question: "wrangler 4.61 导致异步测试时钟前进，先怎么处理？" },
						{ question: "Should the replay-window fix ship in rc2 or wait for 0.12.1?" },
						{ question: "已知问题文档发给桌面端 QA 之前，需要附带 Windows 首屏剖析日志吗？" },
					],
				},
				result: JSON.stringify({ ok: true, itemId: "att-dev-release-questions", state: "open" }),
			},
		],
		[
			"The bump itself is fine. `wrangler 4.61` runs the test with a real clock, and the test signs its payload exactly 300 s in the past. On a slow runner it lands one second late.",
			"I started two agents on `mac-studio`, each in its own worktree. One widens the window, the other checks that the limiter tests do not depend on it.",
			`已知问题写成了提案，放在 [v0.12 发布说明](${RELEASE_NOTES_URL}) 里等你看，正文没有改动。测试跑完后我会带着结果回到这里。`,
		].join("\n\n"),
	);
	const agentQuestions: CloudMessageEntry[] = [
		{
			id: 95,
			type: "message",
			timestamp: now - 3 * MINUTE,
			message: {
				role: "user",
				content: [
					{
						type: "text",
						text: "Question agentq_demo_unused of agent:mac-studio/ag-limiter-check:\n限流测试发现重放窗口调整后有一条断言依赖旧窗口，怎么处理？\n- 同步更新断言窗口\n- 保留旧窗口并加特例\n\nUse agent_answer.",
					},
				],
			},
		},
		{
			id: 96,
			type: "message",
			timestamp: now - 90 * SECOND,
			message: {
				role: "user",
				content: [
					{
						type: "text",
						text: "Question agentq_demo_with_bot of agent:mac-studio/ag-replay-window:\n重放窗口补丁要覆盖哪些时钟分支？\n- 仅覆盖签名校验容差\n- 同时放宽心跳超时\n\nUse agent_answer.",
					},
				],
			},
		},
	];
	return [...ready, ...open, ...fix, ...agentQuestions];
}

// ---------------------------------------------------------------------------
// Conversations, needs, agents
// ---------------------------------------------------------------------------

function pikaDevConversations(now: number): CloudConversationDetail[] {
	const own = (overrides: Omit<Parameters<typeof conversation>[1], "botId">) => conversation(now, { botId: PIKA_DEV, ...overrides });
	/** A run that no one keeps: the server releases it when it has finished. */
	const run = { ownerKind: "bot_automated", lifecycleState: "released" } as const;
	const push = { ...run, name: "GitHub main push", projectId: "proj_pika", trustClass: "untrusted_external" } as const;
	return [
		own({
			id: HOME_CHAT,
			name: "Main is red after wrangler 4.61",
			logicalKey: `direct:${PIKA_DEV}`,
			createdAt: now - 6 * DAY,
			ago: 2 * MINUTE + 20 * SECOND,
			contextUsage: { tokens: 180_000, contextWindow: 1_000_000, percent: 18 },
			usage: {
				models: {
					"magpie/claude-sonnet-5-5": {
						input: 96_000,
						output: 14_200,
						cacheRead: 1_240_000,
						cacheWrite: 88_000,
						totalTokens: 1_438_200,
						cost: { input: 0.12, output: 0.18, cacheRead: 0.72, cacheWrite: 0.12, total: 1.14 },
					},
				},
				tools: {},
			},
		}),
		own({
			...push,
			id: "cc_dev_push_live",
			lifecycleState: "active",
			logicalKey: "hook:whr_9a00a5a",
			status: "running",
			createdAt: now - 40 * SECOND,
			ago: 5 * SECOND,
		}),
		// Twelve earlier ones.
		own({ id: PIN_BIOME_CHAT, name: "Pin Biome in the catalog", projectId: "proj_pika", ago: 21 * MINUTE }),
		own({
			id: "cc_dev_sweep",
			name: "Weekday release sweep",
			projectId: "proj_pika",
			logicalKey: "auto:auto_release_sweep",
			createdAt: now - 18 * DAY,
			ago: 3 * HOUR,
		}),
		own({
			...run,
			id: "cc_dev_look_1",
			name: "Look around",
			status: "error",
			lastError: "It took longer than the limit of 12 turns.",
			ago: 5 * HOUR,
		}),
		own({ ...push, id: "cc_dev_push_1", logicalKey: "hook:whr_902e5b8", ago: 6 * HOUR }),
		own({ id: "cc_dev_room", name: "#design-review", logicalKey: "room:design-review:owner_trusted", ago: 8 * HOUR }),
		own({ id: "cc_dev_doc", name: "Pika 0.12.0 Release Spec", logicalKey: "doc:doc_Rs8pLm2QxV5tYb9KdN3wHc", ago: 10 * HOUR }),
		own({ ...push, id: "cc_dev_push_2", logicalKey: "hook:whr_a782d61", ago: 11 * HOUR }),
		own({ id: "cc_dev_windows", name: "Trace the slow first paint on Windows", projectId: "proj_pika", ago: 26 * HOUR }),
		own({ ...run, id: "cc_dev_digest", name: "Staging health digest", ago: 27 * HOUR }),
		own({ ...run, id: "cc_dev_look_2", name: "Look around", ago: 29 * HOUR }),
		own({ id: "cc_dev_sidebar", name: "修复侧栏长标题截断", projectId: "proj_pika", ago: 31 * HOUR }),
		own({ id: "cc_dev_wrangler", name: "Compare the test clocks of wrangler 4.60 and 4.61", ago: 52 * HOUR }),
	];
}

function otherConversations(now: number): CloudConversationDetail[] {
	return [
		conversation(now, {
			id: "cc_ci_probe",
			botId: CI_WATCHER,
			name: "Disk and snapshot probe",
			logicalKey: "auto:auto_ci_probe",
			model: "gpt-6.2-astra",
			status: "running",
			createdAt: now - 11 * DAY,
			ago: 30 * SECOND,
		}),
		conversation(now, {
			id: "cc_train_notes",
			botId: RELEASE_TRAIN,
			name: "Checklist for v0.12.0-rc2",
			projectId: "proj_pika",
			ago: 3 * HOUR + 4 * MINUTE,
		}),
		conversation(now, {
			id: "cc_paper_sweep",
			botId: PAPER_REVIEWER,
			name: "Weekday rebuttal build sweep",
			projectId: "proj_paper",
			logicalKey: "auto:auto_rebuttal_sweep",
			createdAt: now - 9 * DAY,
			ago: HOUR + 4 * MINUTE,
		}),
		conversation(now, {
			id: "cc_oncall_deploy",
			botId: ONCALL_TRIAGE,
			name: "Deploy pipeline failures",
			projectId: "proj_infra",
			ago: 2 * DAY,
		}),
	];
}

function openAttention(now: number): AttentionItem[] {
	const item = (
		seq: number,
		ago: number,
		rest: Omit<AttentionItem, "id" | "source" | "state" | "status" | "priority" | "attentionSeq" | "projRev" | "createdAt" | "updatedAt"> &
			Partial<Pick<AttentionItem, "source" | "priority">>,
	): AttentionItem => ({
		id: rest.itemId,
		source: "pika",
		state: "open",
		status: "open",
		priority: "normal",
		attentionSeq: seq,
		projRev: 1,
		createdAt: now - ago,
		updatedAt: now - ago,
		...rest,
	});
	return [
		item(9, 3 * HOUR, {
			itemId: "att-dev-digest-failed",
			kind: "bot_failure",
			priority: "high",
			botId: PIKA_DEV,
			title: "Scheduled bot run failed",
			body: "The staging health digest could not start before its grace period ended, so this run was cancelled.",
			targetSummary: "auto_staging_digest",
			metadata: {
				sourceKind: "schedule",
				automationId: "auto_staging_digest",
				scheduleRev: 1,
				utcSlotMs: now - 3 * HOUR,
				terminalState: "cancelled",
			},
		}),
		item(10, 31 * MINUTE, {
			itemId: "att-paper-table3",
			kind: "bot_need",
			botId: PAPER_REVIEWER,
			convId: "cc_paper_sweep",
			title: "Update Table 3 to the seed-3 ablation numbers",
			body: "results/ablation-seed3.csv is newer than the table. Table 3 still shows the seed-2 mean (71.4) instead of 73.1.",
			metadata: { needKind: "proposal", workerBranch: "bot/paper-reviewer/table-3" },
		}),
		item(11, 19 * MINUTE, {
			itemId: "att-dev-pull-request",
			kind: "host_approval",
			source: "conv",
			priority: "high",
			botId: PIKA_DEV,
			convId: PIN_BIOME_CHAT,
			toolName: "cloud_mcp_call",
			title: "Open a pull request",
			body: "Pins Biome 2.4 in the catalog. 48 of 48 tests pass.",
			targetSummary: "Call remote MCP github/create_pull_request",
			frozenPolicyTarget: { toolName: "cloud_mcp_call", serverId: "github", remoteToolName: "create_pull_request" },
			metadata: { branch: "bot/pika-dev/pin-biome", workerBranch: "bot/pika-dev/pin-biome" },
		}),
		item(12, 9 * MINUTE, {
			itemId: "att-bot-question",
			kind: "bot_question",
			priority: "high",
			botId: CI_WATCHER,
			convId: "cc_ci_probe",
			toolName: "bot_ask",
			title: "Rotate SQLite snapshots weekly instead of nightly?",
			body: "Snapshot directory grew to 18.4 GB on /var/lib/pika/backups overnight. Weekly rotation keeps three days of headroom.",
			questions: [
				{
					question: "Rotate SQLite snapshots weekly instead of nightly?",
					options: [
						{ label: "Rotate weekly", detail: "Keeps three days of disk headroom without touching retention." },
						{ label: "Raise disk limit to 32 GB", detail: "Keep nightly snapshots on the current volume." },
						{ label: "Move backups to R2", detail: "Stream compressed snapshots off the host." },
						{ label: "Keep nightly, alert at 90 %", detail: "No change unless disk usage climbs further." },
					],
				},
			],
		}),
		item(13, 6 * MINUTE, {
			itemId: "att-dev-release-questions",
			kind: "bot_question",
			priority: "high",
			botId: PIKA_DEV,
			convId: HOME_CHAT,
			toolName: "bot_ask",
			title: "wrangler 4.61 导致异步测试时钟前进，先怎么处理？",
			item: { no: 15, title: "发布说明补充已知问题并核对桌面端 QA 反馈与首屏性能回归记录" },
			questions: [
				{
					question: "wrangler 4.61 导致异步测试时钟前进，先怎么处理？",
					options: [
						{ label: "固定在 4.60", detail: "先恢复 main 绿灯，下周再适配新时钟行为。" },
						{ label: "升级到 4.61 并放宽窗口", detail: "把重放窗口测试放宽 5 秒，保留最新依赖。" },
						{ label: "仅在 worker 测试使用假时钟", detail: "不改生产窗口，重写三条超时单测。" },
						{ label: "暂缓升级并开追踪项", detail: "维持现状，等上游修复后再评估。" },
					],
				},
				{
					question: "Should the replay-window fix ship in rc2 or wait for 0.12.1?",
					options: [
						{ label: "Include in rc2", detail: "One-line margin fix, already tested on mac-studio." },
						{ label: "Hold for 0.12.1", detail: "Keep rc2 frozen while desktop QA finishes." },
						{ label: "Cut rc3 tonight", detail: "Bundle replay fix with Windows first-paint trace." },
						{ label: "Cherry-pick to main only", detail: "Do not re-tag the release candidate." },
					],
				},
				{
					question: "已知问题文档发给桌面端 QA 之前，需要附带 Windows 首屏剖析日志吗？",
					options: [
						{ label: "附带脱敏摘要", detail: "只贴耗时分布和帧率，不包含本机路径。" },
						{ label: "只发发布说明链接", detail: "等 gpu-dev 恢复后再补完整日志。" },
						{ label: "附带完整 trace 文件", detail: "方便 QA 复现首屏卡顿位置。" },
						{ label: "暂不发送，等今晚汇总", detail: "与压测报告一起发到群组。" },
					],
				},
			],
		}),
		item(14, 2 * MINUTE + 40 * SECOND, {
			itemId: "att-dev-release-notes",
			kind: "doc_proposal",
			source: "docs",
			botId: PIKA_DEV,
			convId: HOME_CHAT,
			docId: "doc_Rs8pLm2QxV5tYb9KdN3wHc",
			title: "v0.12 发布说明：补充已知问题",
			body: "补充两条已知问题：分屏时光标不同步，Windows 首次绘制较慢。",
		}),
	];
}

/** `GET /bots/:id` sends attention rows under `needs`. The protocol type still names only the kinds of Bots v1. */
export function needRecordOf(item: AttentionItem): BotNeedRecord {
	return { ...item, status: item.state } as unknown as BotNeedRecord;
}

function controlledAgents(home: string, now: number): AgentInfo[] {
	const working = (agentId: string, name: string, worktree: string, rest: Partial<AgentInfo>): AgentInfo => ({
		agentId,
		sessionId: `sess-${agentId}`,
		rootSessionId: `sess-${agentId}`,
		name,
		cwd: `${home}/Code/pika-worktrees/${worktree}`,
		worktreePath: `${home}/Code/pika-worktrees/${worktree}`,
		projectName: "pika",
		projectKey: "repo:github.com/pika-labs/pika",
		runState: "running",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		thinking: "high",
		createdAt: now - 4 * MINUTE,
		updatedAt: now - 4 * MINUTE,
		controller: {
			actor: `actor:bot:${PIKA_DEV}`,
			actorKind: "bot",
			botId: PIKA_DEV,
			conversationId: HOME_CHAT,
			controllerGeneration: 1,
			botEpoch: 1,
			execFloor: "propose-only",
		},
		...rest,
	});
	return [
		working("ag-replay-window", "Widen the replay window", "replay-window", {
			provider: "anthropic",
			model: MODEL,
			face: 7,
			pid: 61_204,
			contextUsage: { tokens: 38_000, contextWindow: 1_000_000, percent: 4 },
			telemetry: {
				recent: [
					{ kind: "edit", what: "webhook_replay.rs", at: now - 6 * SECOND, live: true },
					{ kind: "read", what: "webhook.rs", at: now - 50 * SECOND, n: 3 },
				],
				compactions: 0,
				models: [MODEL],
			},
		}),
		working("ag-limiter-check", "核对限流测试与重放窗口", "limiter-check", {
			provider: "openai",
			model: "gpt-6.2-astra",
			face: 10,
			pid: 61_219,
			contextUsage: { tokens: 29_000, contextWindow: 1_050_000, percent: 3 },
			telemetry: {
				recent: [
					{ kind: "run", what: "cargo test limiter", at: now - 9 * SECOND, live: true },
					{ kind: "read", what: "limiter.rs", at: now - 70 * SECOND, n: 2 },
				],
				compactions: 0,
				models: ["gpt-6.2-astra"],
			},
		}),
	];
}

function offlineControlledAgents(home: string, now: number): AgentInfo[] {
	return [
		{
			agentId: "ag-win-paint",
			sessionId: "sess-ag-win-paint",
			rootSessionId: "sess-ag-win-paint",
			name: "Trace Windows first paint",
			cwd: `${home}/Code/pika-worktrees/win-paint`,
			worktreePath: `${home}/Code/pika-worktrees/win-paint`,
			projectName: "pika",
			projectKey: "repo:github.com/pika-labs/pika",
			runState: "running",
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			pendingRequests: [],
			provider: "anthropic",
			model: MODEL,
			thinking: "medium",
			face: 14,
			createdAt: now - 18 * MINUTE,
			updatedAt: now - 11 * MINUTE,
			controller: {
				actor: `actor:bot:${PIKA_DEV}`,
				actorKind: "bot",
				botId: PIKA_DEV,
				conversationId: HOME_CHAT,
				controllerGeneration: 1,
				botEpoch: 1,
				execFloor: "propose-only",
			},
		},
	];
}

function latestItemNote(item: Pick<BotItemDetail, "status" | "notes">): string | undefined {
	for (let i = item.notes.length - 1; i >= 0; i -= 1) {
		const note = item.notes[i]!;
		if (note.status === item.status && note.text.trim()) return note.text;
	}
	return undefined;
}

export function summarizeBotItem(detail: BotItemDetail): BotItemSummary {
	const note = latestItemNote(detail);
	return {
		no: detail.no,
		title: detail.title,
		status: detail.status,
		...(note ? { note } : {}),
		links: [...detail.links],
		createdAt: detail.createdAt,
		updatedAt: detail.updatedAt,
		...(detail.closedAt !== undefined ? { closedAt: detail.closedAt } : {}),
	};
}

function designBotItems(now: number): Record<string, BotItemDetail[]> {
	const make = (input: Omit<BotItemDetail, "note">): BotItemDetail => {
		const note = latestItemNote(input);
		return { ...input, ...(note ? { note } : {}) };
	};

	const pikaDevItems: BotItemDetail[] = [
		make({
			no: 14,
			title: "Fix webhook replay window regression after wrangler 4.61 real-clock upgrade",
			status: "in_progress",
			links: [
				"agent:mac-studio/ag-replay-window",
				"agent:mac-studio/ag-limiter-check",
				"https://github.com/pika-labs/pika/pull/422",
			],
			body: "wrangler 4.61 runs worker tests against the real clock instead of a frozen clock. Tests that sign payloads exactly 300 s in the past flake on slow runners.\n\nKeep the production 300 s boundary intact and verify the rate-limiter suite does not assume a zero-drift boundary.",
			notes: [
				{
					at: now - 25 * MINUTE,
					by: "bot",
					convId: HOME_CHAT,
					taskId: "t_replay_1",
					status: "planned",
					text: "Identified failing test replay_rejects_payload_older_than_300s on main.",
				},
				{
					at: now - 4 * MINUTE,
					by: "bot",
					convId: HOME_CHAT,
					taskId: "t_replay_2",
					status: "in_progress",
					text: "Started two agents on mac-studio to widen the test fixture margin and verify limiter tests.",
				},
			],
			createdAt: now - 25 * MINUTE,
			updatedAt: now - 4 * MINUTE,
		}),
		make({
			no: 15,
			title: "发布说明补充已知问题并核对桌面端 QA 验收清单与分屏光标同步回归",
			status: "in_progress",
			links: ["doc:cloud:doc_Rs8pLm2QxV5tYb9KdN3wHc", "agent:gpu-dev/ag-win-paint", "agent:retired-box/ag-old-run"],
			body: "在 v0.12.0 发布说明中补充两个已知问题：分屏视图光标偶发不同步，以及 Windows 首次绘制耗时偏高。只提交文档提案，等待主人审阅后再合并正文。",
			notes: [
				{
					at: now - 16 * MINUTE,
					by: "owner",
					status: "in_progress",
					text: "先用提案形式补充已知问题，不要直接改动正文。",
				},
				{
					at: now - 3 * MINUTE,
					by: "bot",
					convId: HOME_CHAT,
					taskId: "t_notes_1",
					status: "in_progress",
					text: "已在发布说明文档提交两条已知问题提案，同时在 gpu-dev 跟踪 Windows 首次绘制记录。",
				},
			],
			createdAt: now - 18 * MINUTE,
			updatedAt: now - 3 * MINUTE,
		}),
		make({
			no: 12,
			title: "Pin Biome 2.4 in workspace catalog",
			status: "in_progress",
			links: [],
			body: "Upgrade Biome across the root workspace catalog and verify zero new formatting drift.",
			notes: [
				{
					at: now - 19 * MINUTE,
					by: "bot",
					convId: PIN_BIOME_CHAT,
					taskId: "t_biome_1",
					status: "in_progress",
					text: "48 of 48 tests pass on branch bot/pika-dev/pin-biome.",
				},
			],
			createdAt: now - 45 * MINUTE,
			updatedAt: now - 19 * MINUTE,
		}),
		make({
			no: 11,
			title: "Desktop QA sign-off for v0.12.0-rc2",
			status: "waiting",
			links: ["doc:cloud:doc_Rs8pLm2QxV5tYb9KdN3wHc"],
			body: "Hold tagging v0.12.0 until desktop QA verifies auto-update and offline reconnect on macOS and Windows.",
			notes: [
				{
					at: now - 2 * HOUR,
					by: "bot",
					convId: HOME_CHAT,
					taskId: "t_qa_1",
					status: "waiting",
					text: "Waiting on Windows first-paint trace from QA",
				},
			],
			createdAt: now - 5 * HOUR,
			updatedAt: now - 2 * HOUR,
		}),
		make({
			no: 10,
			title: "确认夜间 SQLite 快照轮转周期与磁盘告警阈值",
			status: "waiting",
			links: [],
			body: "夜间快照目录已达 18.4 GB，需要决定改为按周轮转还是提高保留空间上限。",
			notes: [
				{
					at: now - 40 * MINUTE,
					by: "owner",
					status: "waiting",
					text: "等本周压测结果出来再定",
				},
			],
			createdAt: now - 3 * HOUR,
			updatedAt: now - 40 * MINUTE,
		}),
		make({
			no: 16,
			title: "Audit dark-theme contrast in narrow sidebars and popovers",
			status: "planned",
			links: [],
			body: "Check focus outlines and muted ink legibility at 390 px and 1280 px.",
			notes: [],
			createdAt: now - 6 * HOUR,
			updatedAt: now - 6 * HOUR,
		}),
		make({
			no: 17,
			title: "为独立部署脚本补充反向代理 WebSocket 超时配置说明",
			status: "planned",
			links: [],
			body: "整理 Caddy 与 nginx 的空闲连接超时建议，避免长连接被代理提前断开。",
			notes: [],
			createdAt: now - 8 * HOUR,
			updatedAt: now - 8 * HOUR,
		}),
		make({
			no: 13,
			title: "Trim stale R2 staging intents after compaction",
			status: "planned",
			links: [],
			body: "Verify retired staging keys are swept within one alarm cycle.",
			notes: [],
			createdAt: now - 10 * HOUR,
			updatedAt: now - 10 * HOUR,
		}),
		make({
			no: 9,
			title: "Migrate thinking effort picker onto Base UI RadioGroup",
			status: "done",
			links: [],
			body: "Replaced hand-written radiogroup and added the selection-role design gate.",
			notes: [
				{
					at: now - 4 * HOUR,
					by: "owner",
					status: "done",
					text: "Verified keyboard navigation and design-system gate.",
				},
			],
			createdAt: now - 1 * DAY,
			updatedAt: now - 4 * HOUR,
			closedAt: now - 4 * HOUR,
		}),
		make({
			no: 8,
			title: "修复侧栏长标题与中文项目名截断问题",
			status: "done",
			links: [],
			body: "统一侧栏项目名与对话标题的截断与提示逻辑。",
			notes: [
				{
					at: now - 12 * HOUR,
					by: "bot",
					convId: "cc_dev_sidebar",
					taskId: "t_sidebar_1",
					status: "done",
					text: "已合并并验证 390px 窄屏显示效果。",
				},
			],
			createdAt: now - 2 * DAY,
			updatedAt: now - 12 * HOUR,
			closedAt: now - 12 * HOUR,
		}),
		make({
			no: 7,
			title: "Compare test clocks of wrangler 4.60 and 4.61",
			status: "done",
			links: [],
			body: "Reproduced the wall-clock change in miniflare.",
			notes: [
				{
					at: now - 1 * DAY,
					by: "bot",
					convId: "cc_dev_wrangler",
					taskId: "t_wrangler_1",
					status: "done",
					text: "Confirmed 4.61 advances the clock during async worker tests.",
				},
			],
			createdAt: now - 2 * DAY,
			updatedAt: now - 1 * DAY,
			closedAt: now - 1 * DAY,
		}),
		make({
			no: 6,
			title: "Backfill legacy v1 webhook receipts",
			status: "cancelled",
			links: [],
			body: "Evaluated migrating v1 delivery records.",
			notes: [
				{
					at: now - 2 * DAY,
					by: "owner",
					status: "cancelled",
					text: "Not needed on forward-only alpha.",
				},
			],
			createdAt: now - 3 * DAY,
			updatedAt: now - 2 * DAY,
			closedAt: now - 2 * DAY,
		}),
		make({
			no: 5,
			title: "Benchmark SQLite WAL page size at 64 KiB",
			status: "done",
			links: [],
			body: "Measured p95 write latency on the 1-year corpus.",
			notes: [
				{
					at: now - 4 * DAY,
					by: "bot",
					status: "done",
					text: "No measurable win over default 4 KiB pages.",
				},
			],
			createdAt: now - 5 * DAY,
			updatedAt: now - 4 * DAY,
			closedAt: now - 4 * DAY,
		}),
	];

	return {
		[PIKA_DEV]: pikaDevItems,
		[CI_WATCHER]: [],
		[RELEASE_TRAIN]: [],
		[PAPER_REVIEWER]: [],
		[ONCALL_TRIAGE]: [],
	};
}

// ---------------------------------------------------------------------------
// The fixture
// ---------------------------------------------------------------------------

/**
 * Five Cloud Bots (v2) as the server describes them: `runs` of v1 are empty because every run is a conversation, and a
 * failure names its schedule in `metadata.automationId`.
 */
export function buildDesignBotsFixture(home: string, now = Date.now()): DesignBotsFixture {
	const attention = openAttention(now);
	const conversations = [...pikaDevConversations(now), ...otherConversations(now)];

	const detail = (
		bot: BotViewRecord,
		rest: Partial<Pick<BotDetailData, "automations" | "webhooks" | "pauseStatus">> = {},
	): BotDetailData => {
		const automations = rest.automations ?? [];
		const webhooks = rest.webhooks ?? [];
		const needs = attention.filter((item) => item.botId === bot.id).map(needRecordOf);
		const own: BotConversationSummary[] = conversations.filter((conv) => conv.botId === bot.id);
		return {
			bot: { ...bot, openNeedsCount: needs.length, automationsCount: automations.length, webhooksCount: webhooks.length },
			projectIds: bot.projectIds ?? [],
			slugs: [{ slug: bot.slug, botId: bot.id, status: "active", slugRev: 1, updatedAt: bot.createdAt }],
			automations,
			webhooks,
			conversations: own,
			runs: [],
			needs,
			...(rest.pauseStatus ? { pauseStatus: rest.pauseStatus } : {}),
		};
	};

	const pikaDev = detail(
		botRecord(now, {
			id: PIKA_DEV,
			slug: "pika-dev",
			name: "Pika Dev",
			description: "Watches main, triages CI webhooks, and stages small fixes as proposals.",
			soulMd: PIKA_DEV_SOUL,
			projectIds: ["proj_pika"],
			ageDays: 30,
		}),
		{
			automations: [
				automation(now, {
					id: "auto_release_sweep",
					botId: PIKA_DEV,
					name: "Weekday release sweep",
					prompt: "Run lint, typecheck, the design gates and the worker check on main. Propose a fix when it is small and obvious.",
					triggerKind: "cron",
					scheduleSpec: "0 9 * * 1-5",
					projectId: "proj_pika",
					conversationMode: "persistent",
					nextRunAt: nextAtHour(now, 9),
					lastConvId: "cc_dev_sweep",
					lastStatus: "succeeded",
					createdAt: now - 18 * DAY,
				}),
				automation(now, {
					id: "auto_look_around",
					botId: PIKA_DEV,
					name: "Look around",
					prompt: "Look for drift between the specs and the code, and propose at most one change.",
					triggerKind: "look_around",
					scheduleSpec: "0 13 * * *",
					nextRunAt: nextAtHour(now, 13),
					lastConvId: "cc_dev_look_1",
					lastStatus: "failed",
					createdAt: now - 16 * DAY,
				}),
				automation(now, {
					id: "auto_staging_digest",
					botId: PIKA_DEV,
					name: "Staging health digest",
					prompt: "Read the worker error rates and the reconnect latency of staging. Write a short digest when p95 is over 400 ms.",
					triggerKind: "cron",
					scheduleSpec: "0 18 * * *",
					nextRunAt: nextAtHour(now, 18),
					lastConvId: "cc_dev_digest",
					lastStatus: "failed",
					createdAt: now - 12 * DAY,
				}),
			],
			webhooks: [
				{
					id: MAIN_PUSH_HOOK,
					botId: PIKA_DEV,
					automationId: null,
					name: "GitHub main push",
					provider: "github",
					secretPreview: "whsec_••••9f2a",
					ingestUrl: `https://pika.example.com/api/public/webhooks/${MAIN_PUSH_HOOK}`,
					eventFilter: { events: ["push"], repos: ["pika-labs/pika"] },
					projectId: "proj_pika",
					enabled: true,
					createdAt: now - 10 * DAY,
					updatedAt: now - 10 * DAY,
					lastDeliveryAt: now - 40 * SECOND,
				},
			],
		},
	);

	const ciWatcher = detail(
		botRecord(now, {
			id: CI_WATCHER,
			slug: "ci-watcher",
			name: "CI Watcher",
			description: "Read-only fleet health, disk headroom, and backup auditor.",
			soulMd: CI_WATCHER_SOUL,
			preset: "reader",
			permissionMode: "read-only",
			defaultModel: "gpt-6.2-astra",
			defaultThinking: "low",
			projectIds: ["proj_infra"],
			ageDays: 24,
		}),
		{
			automations: [
				automation(now, {
					id: "auto_ci_probe",
					botId: CI_WATCHER,
					name: "Disk and snapshot probe",
					prompt: "Check free disk space and the size of the snapshot directory on every machine.",
					triggerKind: "interval",
					scheduleSpec: "4h",
					conversationMode: "persistent",
					maxTurns: 6,
					nextRunAt: now + 4 * HOUR,
					lastConvId: "cc_ci_probe",
					lastStatus: "running",
				}),
			],
		},
	);

	const releaseTrain = detail(
		botRecord(now, {
			id: RELEASE_TRAIN,
			slug: "release-train",
			name: "Release Train",
			description: "Cuts release candidates, drafts release notes, and verifies tag gates.",
			soulMd: RELEASE_TRAIN_SOUL,
			projectIds: ["proj_pika"],
			ageDays: 18,
		}),
	);

	const paperReviewer = detail(
		botRecord(now, {
			id: PAPER_REVIEWER,
			slug: "paper-reviewer",
			name: "Paper Reviewer",
			description: "Reviews ICML LaTeX edits, checks citation coverage, and proposes tightening edits in the rebuttal draft.",
			soulMd: PAPER_REVIEWER_SOUL,
			projectIds: ["proj_paper"],
			ageDays: 12,
		}),
		{
			automations: [
				automation(now, {
					id: "auto_rebuttal_sweep",
					botId: PAPER_REVIEWER,
					name: "Weekday rebuttal build sweep",
					prompt: "Compile the ICML rebuttal, check the table numbers, and report stale figures.",
					triggerKind: "cron",
					scheduleSpec: "0 8 * * 1-5",
					projectId: "proj_paper",
					conversationMode: "persistent",
					maxTurns: 10,
					nextRunAt: nextAtHour(now, 8),
					lastConvId: "cc_paper_sweep",
					lastStatus: "succeeded",
					createdAt: now - 9 * DAY,
				}),
			],
		},
	);

	const pausedStatus: BotPauseDrainStatus = {
		status: "cascade_drained",
		botId: ONCALL_TRIAGE,
		paused: true,
		botEpoch: 2,
		pauseCommitted: true,
		cascadeDrained: true,
		cloudDrained: true,
		pendingCloudAborts: [],
		connectedControlNodesAcked: true,
		pendingConnectedNodes: [],
		ackedNodeIds: [],
		knownNodeIds: [],
		offlineNodes: [],
	};
	const oncallTriage = detail(
		botRecord(now, {
			id: ONCALL_TRIAGE,
			slug: "oncall-triage",
			name: "Oncall Triage",
			description: "Triages production alerts, links the failing deploy, and hands over with a concrete repro.",
			soulMd: ONCALL_TRIAGE_SOUL,
			paused: true,
			botEpoch: 2,
			projectIds: ["proj_infra"],
			ageDays: 6,
		}),
		{
			webhooks: [
				{
					id: "wh_deploy_failure",
					botId: ONCALL_TRIAGE,
					automationId: null,
					name: "Deploy pipeline failures",
					provider: "generic",
					secretPreview: "whsec_••••7b03",
					ingestUrl: "https://pika.example.com/api/public/webhooks/wh_deploy_failure",
					projectId: "proj_infra",
					enabled: true,
					createdAt: now - 4 * DAY,
					updatedAt: now - 2 * DAY,
					lastDeliveryAt: now - 2 * DAY,
				},
			],
			pauseStatus: pausedStatus,
		},
	);

	const delivery = (id: string, ago: number, status: BotWebhookDeliveryRecord["status"]): BotWebhookDeliveryRecord => ({
		id,
		webhookId: MAIN_PUSH_HOOK,
		botId: PIKA_DEV,
		provider: "github",
		eventName: "push",
		deliveryId: id,
		status,
		receivedAt: now - ago,
		expiresAt: now - ago + DAY,
		dispatchedAt: now - ago,
		...(status === "acked" ? { ackedAt: now - ago + 2 * MINUTE } : {}),
	});

	return {
		details: Object.fromEntries([pikaDev, ciWatcher, releaseTrain, paperReviewer, oncallTriage].map((entry) => [entry.bot.id, entry])),
		deliveriesByWebhook: {
			[MAIN_PUSH_HOOK]: [
				delivery("whr_9a00a5a", 40 * SECOND, "dispatched"),
				delivery("whr_902e5b8", 6 * HOUR, "acked"),
				delivery("whr_a782d61", 11 * HOUR, "acked"),
			],
			wh_deploy_failure: [],
		},
		botAgents: controlledAgents(home, now),
		offlineBotAgents: offlineControlledAgents(home, now),
		botThreads: new Map(),
		attention,
		closedAttention: [
			{
				id: "att-dev-earlier-question",
				itemId: "att-dev-earlier-question",
				kind: "bot_question",
				source: "conv",
				state: "resolved",
				status: "resolved",
				priority: "normal",
				attentionSeq: 4,
				projRev: 2,
				botId: PIKA_DEV,
				convId: HOME_CHAT,
				toolName: "bot_ask",
				title: "Should we hold rc2 until desktop QA signs off?",
				item: { no: 15, title: "发布说明补充已知问题并核对桌面端 QA 反馈与首屏性能回归记录" },
				questions: [
					{
						question: "Should we hold rc2 until desktop QA signs off?",
						options: [
							{ label: "Hold rc2", detail: "Wait for macOS and Windows first-paint verification." },
							{ label: "Tag anyway", detail: "Cut 0.12.0 now and ship desktop fixes in 0.12.1." },
						],
					},
				],
				answers: ["Hold rc2"],
				answeredFrom: "bot_home",
				delivery: "delivered",
				createdAt: now - 23 * MINUTE,
				updatedAt: now - 20 * MINUTE,
				resolvedAt: now - 20 * MINUTE,
			},
			{
				id: "agentq_demo_unused",
				itemId: "agentq_demo_unused",
				kind: "agent_question",
				source: "node",
				state: "resolved",
				status: "resolved",
				priority: "normal",
				attentionSeq: 18,
				projRev: 3,
				nodeId: "mac-studio",
				botId: PIKA_DEV,
				convId: HOME_CHAT,
				title: "限流测试发现重放窗口调整后有一条断言依赖旧窗口，怎么处理？",
				agent: {
					nodeId: "mac-studio",
					agentId: "ag-limiter-check",
					requestId: "req-limiter-1",
					name: "核对限流测试与重放窗口",
					online: true,
				},
				questions: [
					{
						question: "限流测试发现重放窗口调整后有一条断言依赖旧窗口，怎么处理？",
						options: [
							{ label: "同步更新断言窗口", detail: "与新的 305 秒容差保持一致。" },
							{ label: "保留旧窗口并加特例", detail: "仅对慢速 runner 放宽断言。" },
							{ label: "拆分为独立回归用例", detail: "保留原始 300 秒边界验证。" },
							{ label: "暂缓修改等 CI 结果", detail: "先观察两次夜间构建。" },
						],
					},
				],
				answers: ["同步更新断言窗口"],
				answeredFrom: "agent",
				delivery: "delivered",
				unused: { answers: ["拆分为独立回归用例"], from: "bot" },
				createdAt: now - 5 * MINUTE,
				updatedAt: now - 3 * MINUTE,
				resolvedAt: now - 3 * MINUTE,
			},
			{
				id: "agentq_demo_with_bot",
				itemId: "agentq_demo_with_bot",
				kind: "agent_question",
				source: "node",
				state: "with_bot",
				status: "with_bot",
				priority: "high",
				attentionSeq: 19,
				projRev: 1,
				nodeId: "mac-studio",
				botId: PIKA_DEV,
				convId: HOME_CHAT,
				title: "重放窗口补丁要覆盖哪些时钟分支？",
				agent: {
					nodeId: "mac-studio",
					agentId: "ag-replay-window",
					requestId: "req-replay-1",
					name: "Widen the replay window",
					online: true,
				},
				questions: [
					{
						question: "重放窗口补丁要覆盖哪些时钟分支？",
						options: [
							{ label: "仅覆盖签名校验容差", detail: "只改 300s 签名窗口为 305s，不触碰其余超时。" },
							{ label: "同时放宽心跳超时", detail: "把重连心跳宽限期一并增加 5 秒。" },
							{ label: "改用单调时钟测试夹具", detail: "不修改生产窗口，统一重写计时器测试。" },
							{ label: "仅在 CI 环境变量下放宽", detail: "本地与生产保持严格 300s 窗口。" },
						],
					},
					{
						question: "Should the replay margin also apply to legacy webhook receipts?",
						options: [
							{ label: "Yes, share one constant", detail: "Keep webhook and worker replay margins identical." },
							{ label: "Worker tests only", detail: "Leave webhook receipt verification untouched." },
							{ label: "Behind a config flag", detail: "Allow toggling per environment during rc2." },
							{ label: "Defer to 0.12.1", detail: "Track webhook margin separately after release." },
						],
					},
					{
						question: "测试通过后是否直接向主分支发起合入前复核？",
						options: [
							{ label: "跑完全套 Rust 与 Worker 单测后回报", detail: "汇总结果后由主人确认合入。" },
							{ label: "先只跑受影响的 replay 用例", detail: "最快验证补丁是否转绿。" },
							{ label: "附带压测基线对比报告", detail: "确认没有引入额外序列化开销。" },
							{ label: "仅保存补丁等待桌面端 QA 结论", detail: "暂不进入合入队列。" },
						],
					},
				],
				createdAt: now - 90 * SECOND,
				updatedAt: now - 90 * SECOND,
			},
		],
		conversations,
		messages: { [HOME_CHAT]: homeMessages(now) },
		itemsByBot: designBotItems(now),
	};
}
