import type { BotConversationSummary, CloudBotAutomation, CloudBotWebhook } from "../lib/api";
import type { BotSlugEntry } from "../lib/types";
import type { AgentThreadState } from "../nodes/client";
import type { AgentInfo, BotNeedRecord, BotRunRecord, BotWebhookDeliveryRecord } from "../nodes/contract";
import type { BotDetailData, BotViewRecord } from "../nodes/workspace/BotsView";

function msAgo(minutesAgo: number): number {
	return Date.now() - minutesAgo * 60_000;
}

function msAhead(minutesAhead: number): number {
	return Date.now() + minutesAhead * 60_000;
}

export interface DesignBotsFixture {
	details: Record<string, BotDetailData>;
	deliveriesByWebhook: Record<string, BotWebhookDeliveryRecord[]>;
	botAgents: readonly AgentInfo[];
	botThreads: ReadonlyMap<string, AgentThreadState>;
}

const RELEASE_SHEPHERD_SOUL = `# Release Shepherd

You are the release readiness bot for the Pika monorepo.

## Responsibilities
- Watch pushes to \`main\`, release tags, and nightly build health.
- Keep verification crisp: run \`pnpm run lint\`, \`pnpm run typecheck\`, \`pnpm run test:gates\`, and Rust clippy before suggesting a tag.
- Never push directly or merge branches — prepare isolated proposal worktrees and surface a concise **Needs you** item when human sign-off is needed.

## Voice
Short, factual, and scannable. Put exact failing commands, commit hashes, and diffs first.`;

const RELEASE_SHEPHERD_MEMORY = `## Verified project conventions
- \`packages/agent-modules/pika/index.ts\` must stay strictly last in \`manifest.ts\`.
- \`workers/pika-edge\` targets \`wasm32-unknown-unknown\`; always verify \`pnpm run worker:check\` before cutting a tag.
- Webhooks from GitHub Actions arrive with \`X-Hub-Signature-256\`; clock skew > 300s is rejected by the edge verifier.

## Recent release notes
- 2026-12-06: \`v0.4.1\` shipped cleanly after fixing SQLite WAL checkpoint contention under burst webhook ingestion.
- 2026-12-08: Observed intermittent 2s delay on macOS Keychain lookup after host sleep; retry once before marking run failed.`;

const WATCHDOG_SOUL = `# Infra Watchdog

You perform read-only checks on node heartbeats, disk headroom, and SQLite backup freshness across the fleet.

## Guardrails
- Strictly \`read-only\`. Never mutate files, restart processes, or run write commands.
- Escalate concrete anomalies to **Needs you** with exact host, metric, and reproduction command.`;

const WATCHDOG_MEMORY = `## Fleet baseline
- \`mac-studio\`: primary build host, 2 TB NVMe, ~42% free.
- \`gpu-dev-01\`: remote Linux CUDA node (\`10.0.14.8\`), sleeps after 4h idle when no jobs run.`;

const GARDENER_SOUL = `# Docs Gardener

Keep specs under \`docs/specs/\` aligned with CLI flags and wire protocol types. Propose small doc PRs when drift appears.`;

const GARDENER_MEMORY = `## Watched specs
- \`docs/specs/NODE.md\`
- \`docs/specs/BOTS.md\`
- \`docs/specs/DESIGN_SYSTEM.md\``;

export function buildDesignBotsFixture(home: string): DesignBotsFixture {
	const releaseBot: BotViewRecord = {
		id: "bot_release_shepherd",
		slug: "release-shepherd",
		name: "Release Shepherd",
		description: "Verifies main branch health, triages CI webhooks, and stages release proposals.",
		hostNodeId: "mac-studio",
		hostGeneration: 3,
		previousHostNodeId: "gpu-dev",
		hostMovedAt: msAgo(1_920),
		soulMd: RELEASE_SHEPHERD_SOUL,
		memoryMd: RELEASE_SHEPHERD_MEMORY,
		hasUndo: true,
		preset: "proposer",
		paused: false,
		botEpoch: 2,
		projectIds: ["proj_pika"],
		permissionMode: "propose-only",
		defaultModel: "claude-sonnet-5-5",
		defaultThinking: "medium",
		defaultCwd: `${home}/Code/pika`,
		chatrooms: ["ops-release", "pika-core"],
		lookAround: {
			enabled: true,
			scheduleSpec: "0 */4 * * *",
			timezone: "America/Los_Angeles",
			targets: ["crates/pika-server", "apps/web/src/nodes"],
			maxProposalsPerDay: 4,
			lastRunAt: msAgo(185),
		},
		memoryUpkeep: {
			enabled: true,
			scheduleSpec: "0 3 * * *",
			timezone: "UTC",
			lastRunAt: msAgo(840),
		},
		enabled: true,
		revision: 12,
		createdAt: msAgo(18_400),
		updatedAt: msAgo(14),
		openNeedsCount: 2,
		automationsCount: 2,
		webhooksCount: 2,
	};

	const watchdogBot: BotViewRecord = {
		id: "bot_infra_watchdog",
		slug: "infra-watchdog",
		name: "Infra Watchdog",
		description: "Read-only fleet health, disk headroom, and backup auditor.",
		hostNodeId: "gpu-dev",
		hostGeneration: 1,
		soulMd: WATCHDOG_SOUL,
		memoryMd: WATCHDOG_MEMORY,
		hasUndo: false,
		preset: "reader",
		paused: false,
		botEpoch: 1,
		projectIds: [],
		permissionMode: "read-only",
		defaultModel: "gpt-6.2-astra",
		defaultThinking: "low",
		defaultCwd: `${home}/Code/infra`,
		chatrooms: ["ops-alerts"],
		lookAround: {
			enabled: false,
			scheduleSpec: "0 */6 * * *",
			timezone: "UTC",
			targets: [],
			maxProposalsPerDay: 2,
		},
		memoryUpkeep: {
			enabled: true,
			scheduleSpec: "0 4 * * *",
			timezone: "UTC",
		},
		enabled: true,
		revision: 4,
		createdAt: msAgo(12_000),
		updatedAt: msAgo(260),
		openNeedsCount: 1,
		automationsCount: 1,
		webhooksCount: 0,
	};

	const gardenerBot: BotViewRecord = {
		id: "bot_docs_gardener",
		slug: "docs-gardener",
		name: "Docs Gardener",
		description: "Checks protocol and spec drift across docs/specs/.",
		hostNodeId: "mac-studio",
		hostGeneration: 1,
		soulMd: GARDENER_SOUL,
		memoryMd: GARDENER_MEMORY,
		hasUndo: false,
		preset: "proposer",
		paused: true,
		botEpoch: 1,
		projectIds: [],
		permissionMode: "propose-only",
		defaultModel: "claude-sonnet-5-5",
		defaultThinking: "low",
		defaultCwd: `${home}/Code/pika`,
		chatrooms: [],
		lookAround: { enabled: false },
		memoryUpkeep: { enabled: true, scheduleSpec: "0 3 * * *", timezone: "UTC" },
		enabled: false,
		revision: 2,
		createdAt: msAgo(9_600),
		updatedAt: msAgo(3_200),
		openNeedsCount: 0,
		automationsCount: 0,
		webhooksCount: 0,
	};

	const releaseAutomations: CloudBotAutomation[] = [
		{
			id: "auto_daily_release",
			botId: releaseBot.id,
			name: "Weekday release readiness sweep",
			prompt:
				"Run lint, typecheck, design-system gate, and worker wasm check on main. Summarize any regressions and open a proposal if a minimal fix is obvious.",
			triggerKind: "cron",
			scheduleSpec: "0 9 * * 1-5",
			timezone: "America/Los_Angeles",
			conversationMode: "persistent",
			overlapPolicy: "skip",
			projectId: "proj_pika",
			permissionMode: null,
			cwd: `${home}/Code/pika`,
			enabled: true,
			maxTurns: 16,
			missedRunGraceMin: 60,
			lastRunAt: msAgo(42),
			lastStatus: "succeeded",
			createdAt: msAgo(14_000),
			updatedAt: msAgo(42),
		},
		{
			id: "auto_staging_digest",
			botId: releaseBot.id,
			name: "Staging telemetry health digest",
			prompt:
				"Inspect Cloudflare Worker error rates and recent DO reconnect latency; post a concise digest to #ops-release if p95 exceeds 400ms.",
			triggerKind: "interval",
			scheduleSpec: "6h",
			timezone: "UTC",
			conversationMode: "fresh",
			overlapPolicy: "queue_one",
			permissionMode: "read-only",
			enabled: false,
			maxTurns: 8,
			missedRunGraceMin: 30,
			lastRunAt: msAgo(910),
			lastStatus: "succeeded",
			createdAt: msAgo(8_200),
			updatedAt: msAgo(300),
		},
	];

	const releaseWebhooks: CloudBotWebhook[] = [
		{
			id: "wh_gh_release_01",
			botId: releaseBot.id,
			automationId: "auto_daily_release",
			name: "GitHub main push & tags",
			provider: "github",
			secretPreview: "whsec_••••9f2a",
			ingestUrl: "https://pika.example.com/api/public/webhooks/wh_gh_release_01",
			eventFilter: { events: ["push", "release"], repos: ["pika-labs/pika"] },
			enabled: true,
			createdAt: msAgo(10_500),
			updatedAt: msAgo(30),
			lastDeliveryAt: msAgo(2),
		},
		{
			id: "wh_pd_alert_02",
			botId: releaseBot.id,
			name: "Deploy pipeline failure hook",
			provider: "generic",
			secretPreview: "whsec_••••41c8",
			ingestUrl: "https://pika.example.com/api/public/webhooks/wh_pd_alert_02",
			enabled: true,
			createdAt: msAgo(4_200),
			updatedAt: msAgo(4_200),
			lastDeliveryAt: msAgo(310),
		},
	];

	const releaseRuns: BotRunRecord[] = [
		{
			id: "run_rs_live",
			botId: releaseBot.id,
			hostNodeId: "mac-studio",
			triggerKind: "webhook",
			triggerRef: "wh_gh_release_01 · push refs/heads/main",
			permissionMode: "propose-only",
			status: "running",
			sessionId: "sess_rs_live",
			summary: "Verifying push 9a00a5a across apps/web and workers/pika-edge…",
			startedAt: msAgo(2),
			finishedAt: null,
		},
		{
			id: "run_rs_cron",
			botId: releaseBot.id,
			automationId: "auto_daily_release",
			hostNodeId: "mac-studio",
			triggerKind: "cron",
			triggerRef: "Weekday release readiness sweep",
			permissionMode: "propose-only",
			status: "succeeded",
			sessionId: "sess_rs_cron",
			workerBranch: "bot/release-shepherd/webhook-skew-fix",
			summary: "All 3 Rust crates + @pika/web gates green. Staged branch bot/release-shepherd/webhook-skew-fix for review.",
			startedAt: msAgo(46),
			finishedAt: msAgo(42),
		},
		{
			id: "run_rs_look",
			botId: releaseBot.id,
			hostNodeId: "mac-studio",
			triggerKind: "look_around",
			permissionMode: "read-only",
			status: "failed",
			error: "Read-only scan timed out after 30s while indexing untracked build artifacts in target/debug.",
			startedAt: msAgo(186),
			finishedAt: msAgo(185),
		},
		{
			id: "run_rs_upkeep",
			botId: releaseBot.id,
			hostNodeId: "mac-studio",
			triggerKind: "memory_upkeep",
			permissionMode: "read-only",
			status: "succeeded",
			summary: "Consolidated 7 recent run notes into 2 durable MEMORY.md facts (backup saved for Undo).",
			startedAt: msAgo(842),
			finishedAt: msAgo(840),
		},
	];

	const releaseNeeds: BotNeedRecord[] = [
		{
			id: "need_rs_failed_many",
			botId: releaseBot.id,
			runId: "run_rs_failed",
			hostNodeId: "mac-studio",
			kind: "suggestion",
			title: `${releaseAutomations[0]!.name} failed 3 times`,
			body: "The model provider refused the request: the key is not valid.",
			metadata: {
				failure: {
					kind: "failed",
					task: releaseAutomations[0]!.id,
					triggerKind: "cron",
					automationId: releaseAutomations[0]!.id,
					count: 3,
					lastAt: msAgo(12),
				},
			},
			status: "open",
			createdAt: msAgo(2_900),
		},
		{
			id: "need_rs_webhook",
			botId: releaseBot.id,
			hostNodeId: "mac-studio",
			kind: "suggestion",
			title: "GitHub webhook failed 2 times",
			body: "The machine or Pika stopped while the bot was working.",
			metadata: {
				failure: {
					kind: "failed",
					task: "webhook:wh_gh_release_01",
					triggerKind: "webhook",
					count: 2,
					lastAt: msAgo(31),
					deliveries: [
						{ id: "whd_release_02", expiresAt: msAgo(31 - 7 * 1_440) },
						{ id: "whd_release_01", expiresAt: msAgo(34 - 7 * 1_440) },
					],
				},
			},
			status: "open",
			createdAt: msAgo(34),
		},
		{
			id: "need_rs_failed_once",
			botId: releaseBot.id,
			hostNodeId: "mac-studio",
			kind: "suggestion",
			title: "Look around failed",
			body: "It took longer than the limit of 12 turns.",
			metadata: { failure: { kind: "failed", task: "__look_around__", triggerKind: "look_around", count: 1, lastAt: msAgo(95) } },
			status: "open",
			createdAt: msAgo(95),
		},
		{
			id: "need_rs_missed",
			botId: releaseBot.id,
			hostNodeId: "mac-studio",
			kind: "suggestion",
			title: `${releaseAutomations[0]!.name} missed 2 runs`,
			body: "The machine was off, or Pika did not run on it.",
			metadata: {
				failure: {
					kind: "missed",
					task: releaseAutomations[0]!.id,
					triggerKind: "cron",
					automationId: releaseAutomations[0]!.id,
					count: 2,
					lastAt: msAgo(1_460),
				},
			},
			status: "open",
			createdAt: msAgo(1_400),
		},
		{
			id: "need_rs_proposal_1",
			botId: releaseBot.id,
			runId: "run_rs_cron",
			hostNodeId: "mac-studio",
			kind: "proposal",
			title: "Stage patch for webhook replay skew on slow edge workers",
			body: "Isolated worktree verified with worker tests (48/48 passed). Widens replay drift log detail without loosening the 5-minute HMAC window.",
			metadata: {
				workerBranch: "bot/release-shepherd/webhook-skew-fix",
				url: "https://github.com/pika-labs/pika/pull/412",
			},
			status: "open",
			createdAt: msAgo(41),
		},
		{
			id: "need_rs_approval_2",
			botId: releaseBot.id,
			runId: "run_rs_cron",
			hostNodeId: "mac-studio",
			kind: "approval",
			title: "Ready to cut v0.4.2 release tag once Bots web slice lands",
			body: "14 commits since v0.4.1. Rust workspace tests, worker clippy, and design-system gates are all green on mac-studio.",
			status: "open",
			createdAt: msAgo(18),
		},
		{
			id: "need_rs_resolved_3",
			botId: releaseBot.id,
			hostNodeId: "mac-studio",
			kind: "suggestion",
			title: "Pin Biome 2.0 minor version in workspace catalog",
			body: "Prevents lockfile churn between macOS and Linux CI runners.",
			status: "resolved",
			resolution: "Merged in commit 4c92d1b",
			createdAt: msAgo(1_500),
			resolvedAt: msAgo(1_240),
		},
	];

	const watchdogNeeds: BotNeedRecord[] = [
		{
			id: "need_wd_question_1",
			botId: watchdogBot.id,
			hostNodeId: "gpu-dev",
			kind: "question",
			title: "Should gpu-dev-01 rotate SQLite snapshots weekly instead of daily?",
			body: "Snapshot directory reached 18.4 GB on /var/lib/pika/backups before the host went to sleep.",
			status: "open",
			createdAt: msAgo(275),
		},
	];

	const watchdogAutomations: CloudBotAutomation[] = [
		{
			id: "auto_wd_disk",
			botId: watchdogBot.id,
			name: "Disk & WAL checkpoint probe",
			prompt: "Check free disk space and SQLite WAL file size across local Pika data dirs.",
			triggerKind: "interval",
			scheduleSpec: "4h",
			timezone: "UTC",
			permissionMode: "read-only",
			enabled: true,
			maxTurns: 6,
			lastRunAt: msAgo(280),
			lastStatus: "succeeded",
			createdAt: msAgo(11_000),
			updatedAt: msAgo(280),
		},
	];

	const deliveriesByWebhook: Record<string, BotWebhookDeliveryRecord[]> = {
		wh_gh_release_01: [
			{
				id: "deliv_1",
				webhookId: "wh_gh_release_01",
				botId: releaseBot.id,
				targetNodeId: "mac-studio",
				provider: "github",
				eventName: "push",
				deliveryId: "7a1d-90ef-01",
				status: "dispatched",
				receivedAt: msAgo(2),
				expiresAt: msAhead(1_438),
				dispatchedAt: msAgo(2),
			},
			{
				id: "deliv_2",
				webhookId: "wh_gh_release_01",
				botId: releaseBot.id,
				targetNodeId: "mac-studio",
				provider: "github",
				eventName: "push",
				deliveryId: "6b90-12aa-44",
				status: "acked",
				receivedAt: msAgo(95),
				expiresAt: msAhead(1_345),
				dispatchedAt: msAgo(95),
				ackedAt: msAgo(94),
			},
			{
				id: "deliv_3",
				webhookId: "wh_gh_release_01",
				botId: releaseBot.id,
				targetNodeId: "mac-studio",
				provider: "github",
				eventName: "release",
				deliveryId: "4c10-88be-09",
				status: "buffered",
				receivedAt: msAgo(210),
				expiresAt: msAhead(1_230),
			},
			{
				id: "deliv_4",
				webhookId: "wh_gh_release_01",
				botId: releaseBot.id,
				targetNodeId: "mac-studio",
				provider: "github",
				eventName: "push",
				deliveryId: "1f08-bad0-00",
				status: "rejected",
				error: "Invalid X-Hub-Signature-256 HMAC digest",
				receivedAt: msAgo(520),
				expiresAt: msAhead(920),
			},
		],
		wh_pd_alert_02: [
			{
				id: "deliv_pd_1",
				webhookId: "wh_pd_alert_02",
				botId: releaseBot.id,
				targetNodeId: "mac-studio",
				provider: "generic",
				eventName: "deploy.failed",
				deliveryId: "pd-9921",
				status: "acked",
				receivedAt: msAgo(310),
				expiresAt: msAhead(1_130),
				dispatchedAt: msAgo(310),
				ackedAt: msAgo(309),
			},
			{
				id: "deliv_pd_2",
				webhookId: "wh_pd_alert_02",
				botId: releaseBot.id,
				targetNodeId: "gpu-dev",
				provider: "generic",
				eventName: "deploy.failed",
				deliveryId: "pd-8810",
				status: "expired",
				error: "Host node remained offline past 24h TTL",
				receivedAt: msAgo(1_980),
				expiresAt: msAgo(540),
			},
		],
	};

	const releaseSlugs: BotSlugEntry[] = [
		{ slug: "release-shepherd", botId: releaseBot.id, status: "active", slugRev: 2, updatedAt: msAgo(1_920) },
		{ slug: "release-bot", botId: releaseBot.id, status: "tombstone", slugRev: 1, updatedAt: msAgo(18_400) },
	];

	const releaseConversations: BotConversationSummary[] = [
		{
			id: "cc_rs_live",
			sessionId: "sess_rs_live",
			name: "Main branch push verification",
			status: "running",
			projectId: "proj_pika",
			ownerKind: "bot_persistent",
			botId: releaseBot.id,
			createdAt: msAgo(20),
			updatedAt: msAgo(2),
			lastTurnAt: msAgo(2),
		},
	];

	return {
		details: {
			[releaseBot.id]: {
				bot: releaseBot,
				projectIds: ["proj_pika"],
				slugs: releaseSlugs,
				automations: releaseAutomations,
				webhooks: releaseWebhooks,
				conversations: releaseConversations,
				runs: releaseRuns,
				needs: releaseNeeds,
			},
			[watchdogBot.id]: {
				bot: watchdogBot,
				automations: watchdogAutomations,
				webhooks: [],
				runs: [],
				needs: watchdogNeeds,
			},
			[gardenerBot.id]: {
				bot: gardenerBot,
				automations: [],
				webhooks: [],
				runs: [],
				needs: [],
			},
		},
		deliveriesByWebhook,
		botAgents: [],
		botThreads: new Map(),
	};
}
