import { describe, expect, it } from "vitest";
import {
	AGENT_KINDS, BOT_NEED_KINDS, BOT_NEED_RESOLUTION_STATUSES, BOT_NEED_STATUSES, BOT_PERMISSION_MODES,
	BOT_RUN_STATUSES, BOT_RUN_TRIGGER_KINDS, BOT_TRIGGER_KINDS, BOT_WEBHOOK_DELIVERY_STATUSES,
	BOT_WEBHOOK_PROVIDERS, CAPABILITIES, DEFAULT_BOT_LOOK_AROUND_CONFIG, DEFAULT_BOT_MEMORY_UPKEEP_CONFIG,
	DEFAULT_CONVERSATION_TOOLS, isAgentInfo, isAgentKind, isAgentModelId, isAgentThinkingLevel, isBotAutomation,
	isBotEventFilter, isBotLookAroundConfig, isBotMemorySnapshot, isBotMemoryUndoResult, isBotMemoryUpkeepConfig,
	isBotNeedKind, isBotNeedRecord, isBotNeedStatus, isBotPermissionMode, isBotRecord, isBotRunRecord,
	isBotRunStatus, isBotRunTriggerKind, isBotSlug, isBotToolsConfig, isBotTriggerKind, isBotWebhookDeliveryRecord,
	isBotWebhookDeliveryStatus, isBotWebhookProvider, isBotWebhookRecord, isSafeBranch, isSafeId, isUnixMs,
	LIMITS, PROTOCOL_VERSION,
	PROTOCOL_VERSIONS, parseClientMessage, parseNodeMessage,
	type AgentInfo, type AgentSpawnResult, type BotAutomation, type BotEventFilter, type BotLookAroundConfig,
	type BotMemorySnapshot, type BotMemoryUndoResult, type BotMemoryUpkeepConfig, type BotNeedKind,
	type BotNeedRecord, type BotNeedResolutionStatus, type BotNeedStatus, type BotPermissionMode, type BotRecord,
	type BotRunRecord, type BotRunStatus, type BotRunTriggerKind, type BotToolsConfig, type BotTriggerKind,
	type BotWebhookDeliveryRecord, type BotWebhookDeliveryStatus, type BotWebhookProvider, type BotWebhookRecord,
	type NodeEvent, type Parsed, type Request, type Results,
} from "../src/index.ts";

const NOW_MS = 1_796_743_961_000;
const LATER_MS = NOW_MS + 7 * 24 * 60 * 60 * 1_000;
const roundTrip = <T,>(value: T): unknown => JSON.parse(JSON.stringify(value));

const withGetter = (base: Record<string, unknown>, key: string) => {
	const obj = { ...base };
	Object.defineProperty(obj, key, { get: () => { throw new Error("accessor ran"); }, enumerable: true });
	return obj;
};

const expectPred = (fn: (v: unknown) => boolean, valid: readonly unknown[], invalid: readonly unknown[]) => {
	const describeVal = (v: unknown) => {
		try { return JSON.stringify(v); }
		catch { return Object.prototype.toString.call(v); }
	};
	for (const v of valid) {
		const ok = fn(v);
		expect(ok, ok ? undefined : `valid: ${describeVal(v)}`).toBe(true);
	}
	for (const v of invalid) {
		const ok = fn(v);
		expect(ok, !ok ? undefined : `invalid: ${describeVal(v)}`).toBe(false);
	}
};

const expectParsed = <T,>(parse: (v: unknown) => Parsed<T>, valid: readonly unknown[], invalid: readonly unknown[]) => {
	for (const v of valid) {
		const r = parse(v);
		expect(r.ok, r.ok ? undefined : `valid: ${JSON.stringify(v)}`).toBe(true);
	}
	for (const v of invalid) {
		const r = parse(v);
		expect(r.ok, !r.ok ? undefined : `invalid: ${JSON.stringify(v)}`).toBe(false);
	}
};

const makeAgent = (overrides: Partial<AgentInfo> = {}): AgentInfo => ({
	agentId: "a1",
	sessionId: "sess-1",
	rootSessionId: "sess-1",
	cwd: "/work/repo",
	runState: "idle",
	archived: false,
	pinned: false,
	generation: 1,
	leafId: "e1",
	pendingRequests: [],
	...overrides,
});

const makeAutomation = (overrides: Partial<BotAutomation> = {}): BotAutomation => ({
	id: "auto_01JBOTAUTO001",
	botId: "bot_01JBOT0001",
	name: "Morning CI Sweep",
	prompt: "Inspect failed CI workflows and report actionable causes.",
	triggerKind: "cron",
	scheduleSpec: "0 9 * * 1-5",
	timezone: "UTC",
	eventFilter: {},
	permissionMode: "propose-only",
	cwd: "/work/pika",
	enabled: true,
	missedRunGraceMin: 60,
	maxTurns: 24,
	lastRunAt: NOW_MS,
	lastStatus: "succeeded",
	createdAt: NOW_MS,
	updatedAt: NOW_MS,
	...overrides,
});

const makeBot = (overrides: Partial<BotRecord> = {}): BotRecord => ({
	id: "bot_01JBOT0001",
	slug: "ci-gardener",
	name: "CI Gardener",
	description: "Watches build failures and proposes focused fixes.",
	avatar: "🌱",
	hostNodeId: "node_macbook",
	hostGeneration: 2,
	previousHostNodeId: "node_linux",
	hostMovedAt: NOW_MS,
	soulMd: "# CI Gardener\nKeep builds green and concise.",
	memoryMd: "## Facts\n- Uses pnpm workspace.",
	hasUndo: true,
	permissionMode: "propose-only",
	defaultModel: "anthropic/claude-sonnet-4-5",
	defaultThinking: "high",
	defaultCwd: "/work/pika",
	tools: { browser: false, desktop: false, mcp: true, memory: true, web: false },
	chatrooms: ["ws-pika", "ops"],
	lookAround: { enabled: true, intervalMinutes: 240, targets: ["/work/pika"], maxProposalsPerDay: 3 },
	memoryUpkeep: { enabled: true, scheduleSpec: "0 3 * * *", timezone: "UTC", maxMemoryBytes: 64 * 1024 },
	enabled: true,
	revision: 4,
	createdAt: NOW_MS,
	updatedAt: NOW_MS,
	openNeedsCount: 1,
	automationsCount: 2,
	webhooksCount: 1,
	...overrides,
});

const makeRun = (overrides: Partial<BotRunRecord> = {}): BotRunRecord => ({
	id: "run_01JBOTRUN001",
	botId: "bot_01JBOT0001",
	automationId: "auto_01JBOTAUTO001",
	hostNodeId: "node_macbook",
	triggerKind: "cron",
	triggerRef: "cron:2026-12-08T09:00:00Z",
	permissionMode: "propose-only",
	status: "succeeded",
	sessionId: "sess_bot_001",
	workerBranch: "herder/fix-flaky-test",
	summary: "Isolated timing flake in test suite and parked proposal.",
	error: null,
	startedAt: NOW_MS,
	finishedAt: NOW_MS,
	...overrides,
});

const makeNeed = (overrides: Partial<BotNeedRecord> = {}): BotNeedRecord => ({
	id: "need_01JBOTNEED001",
	botId: "bot_01JBOT0001",
	runId: "run_01JBOTRUN001",
	hostNodeId: "node_macbook",
	kind: "proposal",
	title: "Fix flaky protocol timer test",
	body: "Verified in isolated worktree `herder/fix-flaky-test`.",
	metadata: { workerBranch: "herder/fix-flaky-test", url: "https://github.com/org/pika/actions/runs/42" },
	status: "open",
	resolution: null,
	createdAt: NOW_MS,
	resolvedAt: null,
	...overrides,
});

const makeWebhook = (overrides: Partial<BotWebhookRecord> = {}): BotWebhookRecord => ({
	id: "wh_01JBOTWH001",
	botId: "bot_01JBOT0001",
	automationId: "auto_01JBOTAUTO001",
	name: "GitHub Actions",
	provider: "github",
	secretPreview: "whsec_••••a1b2",
	ingestUrl: "https://pika.example.com/api/public/webhooks/wh_01JBOTWH001",
	eventFilter: { events: ["workflow_run", "pull_request"], actions: ["completed", "opened"], repos: ["org/pika"] },
	enabled: true,
	createdAt: NOW_MS,
	updatedAt: NOW_MS,
	lastDeliveryAt: NOW_MS,
	...overrides,
});

const makeDelivery = (overrides: Partial<BotWebhookDeliveryRecord> = {}): BotWebhookDeliveryRecord => ({
	id: "del_01JBOTDEL001",
	webhookId: "wh_01JBOTWH001",
	botId: "bot_01JBOT0001",
	automationId: "auto_01JBOTAUTO001",
	targetNodeId: "node_macbook",
	provider: "github",
	eventName: "workflow_run",
	deliveryId: "72d3162e-cc78-11e3-81ab-4c9367dc0958",
	headers: { "x-github-event": "workflow_run", "x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958" },
	payload: { action: "completed", repository: { full_name: "org/pika" } },
	status: "buffered",
	error: null,
	receivedAt: NOW_MS,
	expiresAt: LATER_MS,
	dispatchedAt: null,
	ackedAt: null,
	...overrides,
});

describe("Pika Bots additive wire contract (docs/specs/BOTS.md)", () => {
	it("keeps PROTOCOL_VERSION = 1 and exposes canonical Bot constants, capabilities, and limits", () => {
		expect(PROTOCOL_VERSION).toBe(1);
		expect(PROTOCOL_VERSIONS).toEqual([1]);
		expect(CAPABILITIES).toContain("bots");
		expect(AGENT_KINDS).toEqual(["agent", "conversation", "bot"]);
		expect(isAgentKind("bot")).toBe(true);

		expect(BOT_PERMISSION_MODES).toEqual(["read-only", "propose-only", "full-access"]);
		expect(BOT_TRIGGER_KINDS).toEqual(["chat", "cron", "interval", "once", "webhook", "chatroom", "look_around", "memory_upkeep"]);
		expect(BOT_RUN_TRIGGER_KINDS).toEqual(["cron", "interval", "once", "look_around", "memory_upkeep"]);
		expect(BOT_RUN_STATUSES).toEqual(["queued", "running", "succeeded", "failed", "stopped"]);
		expect(BOT_NEED_KINDS).toEqual(["approval", "proposal", "suggestion", "question"]);
		expect(BOT_NEED_STATUSES).toEqual(["open", "resolved", "dismissed"]);
		expect(BOT_NEED_RESOLUTION_STATUSES).toEqual(["resolved", "dismissed"]);
		expect(BOT_WEBHOOK_PROVIDERS).toEqual(["generic", "github"]);
		expect(BOT_WEBHOOK_DELIVERY_STATUSES).toEqual(["buffered", "dispatched", "acked", "expired", "rejected"]);

		expect(DEFAULT_BOT_LOOK_AROUND_CONFIG).toEqual({ enabled: false, intervalMinutes: 240 });
		expect(DEFAULT_BOT_MEMORY_UPKEEP_CONFIG).toEqual({ enabled: true, scheduleSpec: "0 3 * * *", timezone: "UTC" });
		expect(LIMITS.maxBotMemoryBytes).toBe(256 * 1024);
		expect(LIMITS.maxBotWebhookBytes).toBe(256 * 1024);
		expect(LIMITS.maxBotAutomations).toBe(128);
		expect(LIMITS.maxBotPageLimit).toBe(500);
		// Both soulMd and memoryMd returned together fit well inside the 1 MiB E2E record cap.
		expect(LIMITS.maxBotMemoryBytes * 2).toBeLessThan(LIMITS.maxRecordBytes);
	});

	it("validates all Bot enum guards cleanly", () => {
		const modes: readonly BotPermissionMode[] = BOT_PERMISSION_MODES;
		const triggers: readonly BotTriggerKind[] = BOT_TRIGGER_KINDS;
		const runTriggers: readonly BotRunTriggerKind[] = BOT_RUN_TRIGGER_KINDS;
		const runStatuses: readonly BotRunStatus[] = BOT_RUN_STATUSES;
		const needKinds: readonly BotNeedKind[] = BOT_NEED_KINDS;
		const needStatuses: readonly BotNeedStatus[] = BOT_NEED_STATUSES;
		const resStatuses: readonly BotNeedResolutionStatus[] = BOT_NEED_RESOLUTION_STATUSES;
		const providers: readonly BotWebhookProvider[] = BOT_WEBHOOK_PROVIDERS;
		const deliveryStatuses: readonly BotWebhookDeliveryStatus[] = BOT_WEBHOOK_DELIVERY_STATUSES;

		expectPred(isBotPermissionMode, modes, ["admin", "write", "", null, undefined, 1]);
		expectPred(isBotTriggerKind, triggers, ["manual", "email", "", null, 0]);
		expectPred(isBotRunTriggerKind, runTriggers, ["chat", "webhook", "chatroom", "", null]);
		expectPred(isBotRunStatus, runStatuses, ["pending", "done", "cancelled", "", null]);
		expectPred(isBotNeedKind, needKinds, ["alert", "error", "", null]);
		expectPred(isBotNeedStatus, needStatuses, ["closed", "pending", "", null]);
		expect(resStatuses).toEqual(["resolved", "dismissed"]);
		expectPred(isBotWebhookProvider, providers, ["gitlab", "stripe", "", null]);
		expectPred(isBotWebhookDeliveryStatus, deliveryStatuses, ["failed", "pending", "", null]);
	});

	it("validates BotToolsConfig, BotEventFilter, BotLookAroundConfig, and BotMemoryUpkeepConfig", () => {
		const validTools: BotToolsConfig[] = [
			{},
			{ memory: true },
			{ browser: true, desktop: false, mcp: true, memory: true, web: true },
		];
		expectPred(isBotToolsConfig, [...validTools, { browser: false, futureTool: true }], [
			null, undefined, "tools", { browser: "yes" }, { desktop: 1 },
		]);
		// Accessors on optional fields are never invoked (treated as absent by `data()`).
		expect(isBotToolsConfig(withGetter({}, "web"))).toBe(true);

		const validFilters: BotEventFilter[] = [
			{},
			{ events: ["push"], actions: ["opened"], repos: ["org/pika"], rooms: ["ws-pika"] },
		];
		expectPred(isBotEventFilter, [...validFilters, { events: ["push"], futureKey: 1 }], [
			null, { events: [""] }, { events: ["a\nb"] }, { repos: Array.from({ length: 65 }, (_, i) => `org/r${i}`) },
		]);
		expect(isBotEventFilter(withGetter({}, "events"))).toBe(true);

		const validLookAround: BotLookAroundConfig[] = [
			{},
			{ enabled: false },
			{
				enabled: true,
				intervalMinutes: 60,
				scheduleSpec: "0 */4 * * *",
				timezone: "America/Los_Angeles",
				prompt: "Look for stale TODOs",
				targets: ["/work/pika"],
				maxProposalsPerDay: 5,
				permissionMode: "read-only",
				lastRunAt: NOW_MS,
			},
			{ enabled: true, permissionMode: null, lastRunAt: null },
		];
		expectPred(isBotLookAroundConfig, [...validLookAround.map(roundTrip), { enabled: true, futureField: "v2" }], [
			null,
			{ enabled: "yes" },
			{ intervalMinutes: 0 },
			{ intervalMinutes: 43_201 },
			{ intervalMinutes: 1.5 },
			{ scheduleSpec: "0 1 * * *\nrm" },
			{ targets: ["   "] },
			{ maxProposalsPerDay: -1 },
			{ maxProposalsPerDay: 101 },
			{ permissionMode: "sudo" },
			{ lastRunAt: "2026-12-08T15:32:41.000Z" },
			{ lastRunAt: -1 },
		]);
		expect(isBotLookAroundConfig(withGetter({ enabled: true }, "intervalMinutes"))).toBe(true);

		const validUpkeep: BotMemoryUpkeepConfig[] = [
			{},
			{ enabled: true, scheduleSpec: "0 3 * * *", timezone: "UTC", hourUtc: 3, maxMemoryBytes: 32_768, prompt: "Deduplicate facts", lastRunAt: NOW_MS },
			{ enabled: false, lastRunAt: null },
		];
		expectPred(isBotMemoryUpkeepConfig, [...validUpkeep.map(roundTrip), { enabled: true, futureField: true }], [
			null,
			{ enabled: 1 },
			{ hourUtc: -1 },
			{ hourUtc: 24 },
			{ maxMemoryBytes: 512 },
			{ maxMemoryBytes: LIMITS.maxBotMemoryBytes + 1 },
			{ timezone: "bad\ntimezone" },
			{ lastRunAt: "2026-12-08T15:32:41.000Z" },
			{ lastRunAt: -5 },
		]);
		expect(isBotMemoryUpkeepConfig(withGetter({ enabled: true }, "scheduleSpec"))).toBe(true);
	});

	it("validates BotAutomation, BotRecord, BotRunRecord, BotNeedRecord, BotWebhookRecord, and BotWebhookDeliveryRecord", () => {
		const minimalBot: BotRecord = {
			id: "bot_1",
			slug: "helper",
			name: "Helper",
			permissionMode: "read-only",
			enabled: true,
			hostGeneration: 1,
			revision: 1,
			createdAt: NOW_MS,
			updatedAt: NOW_MS,
		};
		const nullableBot: BotRecord = {
			...minimalBot,
			hostNodeId: null,
			previousHostNodeId: null,
			hostMovedAt: null,
			defaultModel: null,
			defaultThinking: null,
			defaultCwd: null,
			description: "",
			avatar: "",
			soulMd: "",
			memoryMd: "",
			tools: {},
			chatrooms: [],
			lookAround: {},
			memoryUpkeep: {},
		};
		const richBot = makeBot({ automations: [makeAutomation()] });
		expectPred(isBotRecord, [
			roundTrip(minimalBot),
			roundTrip(nullableBot),
			roundTrip(richBot),
			roundTrip({ ...richBot, futureBotField: "ok" }),
		], [
			null,
			{},
			{ ...minimalBot, id: "../escape" },
			{ ...minimalBot, slug: "Bad-Slug" },
			{ ...minimalBot, slug: "-leading" },
			{ ...minimalBot, slug: "" },
			{ ...minimalBot, name: "   " },
			{ ...minimalBot, name: "bad\nname" },
			{ ...minimalBot, permissionMode: "root" },
			{ ...minimalBot, hostGeneration: 0 },
			{ ...minimalBot, revision: 0 },
			{ ...minimalBot, defaultCwd: "relative/path" },
			{ ...minimalBot, defaultThinking: "turbo" },
			{ ...minimalBot, hostNodeId: "../escape" },
			{ ...minimalBot, hostMovedAt: "2026-12-08T15:32:41.000Z" },
			{ ...minimalBot, createdAt: "2026-12-08T15:32:41.000Z" },
			{ ...minimalBot, createdAt: -1 },
			{ ...minimalBot, soulMd: "x".repeat(LIMITS.maxBotMemoryBytes + 1) },
			{ ...minimalBot, memoryMd: "x".repeat(LIMITS.maxBotMemoryBytes + 1) },
			{ ...minimalBot, openNeedsCount: -1 },
			withGetter({ ...minimalBot }, "slug"),
		]);

		const minimalAuto: BotAutomation = {
			id: "auto_1",
			botId: "bot_1",
			name: "Webhook triage",
			prompt: "Summarize alert.",
			triggerKind: "webhook",
			enabled: true,
			createdAt: NOW_MS,
			updatedAt: NOW_MS,
		};
		const fullAuto = makeAutomation();
		expectPred(isBotAutomation, [
			roundTrip(minimalAuto),
			roundTrip({ ...minimalAuto, scheduleSpec: "", permissionMode: null, cwd: null, lastRunAt: null, lastStatus: null }),
			roundTrip(fullAuto),
			roundTrip({ ...fullAuto, futureAutoField: 1 }),
		], [
			null,
			{ ...minimalAuto, id: "../bad" },
			{ ...minimalAuto, botId: "" },
			{ ...minimalAuto, name: "" },
			{ ...minimalAuto, triggerKind: "manual" },
			{ ...minimalAuto, cwd: "relative/dir" },
			{ ...minimalAuto, missedRunGraceMin: -1 },
			{ ...minimalAuto, maxTurns: 0 },
			{ ...minimalAuto, maxTurns: 501 },
			{ ...minimalAuto, lastStatus: "crashed" },
			withGetter({ ...minimalAuto }, "enabled"),
		]);

		const minimalRun: BotRunRecord = {
			id: "run_1",
			botId: "bot_1",
			triggerKind: "chat",
			permissionMode: "read-only",
			status: "running",
			startedAt: NOW_MS,
		};
		const fullRun = makeRun();
		expectPred(isBotRunRecord, [
			roundTrip(minimalRun),
			roundTrip({ ...minimalRun, automationId: null, hostNodeId: null, triggerRef: null, sessionId: null, workerBranch: null, summary: null, error: null, finishedAt: null }),
			roundTrip(fullRun),
			roundTrip({ ...fullRun, futureRunField: true }),
		], [
			null,
			{ ...minimalRun, id: "../bad" },
			{ ...minimalRun, triggerKind: "unknown" },
			{ ...minimalRun, permissionMode: "sudo" },
			{ ...minimalRun, status: "done" },
			{ ...minimalRun, workerBranch: "-evil-flag" },
			{ ...minimalRun, startedAt: "2026-12-08T15:32:41.000Z" },
			{ ...minimalRun, finishedAt: "2026-12-08T15:32:41.000Z" },
			{ ...minimalRun, startedAt: -1 },
			withGetter({ ...minimalRun }, "status"),
		]);

		const minimalNeed: BotNeedRecord = {
			id: "need_1",
			botId: "bot_1",
			kind: "question",
			title: "Should we upgrade node version?",
			status: "open",
			createdAt: NOW_MS,
		};
		const fullNeed = makeNeed();
		expectPred(isBotNeedRecord, [
			roundTrip(minimalNeed),
			roundTrip({ ...minimalNeed, runId: null, hostNodeId: null, body: "", resolution: null, resolvedAt: null }),
			roundTrip(fullNeed),
			roundTrip({ ...fullNeed, status: "resolved", resolution: "Approved", resolvedAt: LATER_MS, futureNeedField: "v2" }),
		], [
			null,
			{ ...minimalNeed, id: "../bad" },
			{ ...minimalNeed, kind: "alert" },
			{ ...minimalNeed, title: "   " },
			{ ...minimalNeed, title: "line1\nline2" },
			{ ...minimalNeed, status: "closed" },
			{ ...minimalNeed, metadata: "not-an-object" },
			{ ...minimalNeed, metadata: { blob: "x".repeat(40 * 1024) } },
			withGetter({ ...minimalNeed }, "title"),
		]);

		const fullWebhook = makeWebhook();
		const relativeWebhook = makeWebhook({ ingestUrl: "/api/public/webhooks/wh_01JBOTWH001", automationId: null, lastDeliveryAt: null });
		expectPred(isBotWebhookRecord, [
			roundTrip(fullWebhook),
			roundTrip(relativeWebhook),
			roundTrip({ ...fullWebhook, futureWebhookField: 42 }),
		], [
			null,
			{ ...fullWebhook, provider: "bitbucket" },
			{ ...fullWebhook, ingestUrl: "javascript:alert(1)" },
			{ ...fullWebhook, ingestUrl: "relative/no-leading-slash" },
			{ ...fullWebhook, ingestUrl: "/api/public/webhooks/has space" },
			// Security invariant: encrypted secret columns must NEVER appear on wire records.
			{ ...fullWebhook, secretEnc: "aesgcm:deadbeef" },
			{ ...fullWebhook, secret_enc: "aesgcm:deadbeef" },
			withGetter({ ...fullWebhook }, "secretEnc"),
			withGetter({ ...fullWebhook }, "provider"),
		]);

		const fullDelivery = makeDelivery();
		const stringPayloadDelivery = makeDelivery({ payload: "{\"ok\":true}", status: "acked", dispatchedAt: NOW_MS, ackedAt: NOW_MS });
		expectPred(isBotWebhookDeliveryRecord, [
			roundTrip(fullDelivery),
			roundTrip(stringPayloadDelivery),
			roundTrip({ ...fullDelivery, futureDeliveryField: true }),
		], [
			null,
			{ ...fullDelivery, provider: "slack" },
			{ ...fullDelivery, status: "ignored" },
			{ ...fullDelivery, receivedAt: "bad" },
			{ ...fullDelivery, expiresAt: "bad" },
			{ ...fullDelivery, headers: { "bad header": "val" } },
			{ ...fullDelivery, payload: "x".repeat(LIMITS.maxBotWebhookBytes + 1) },
			{ ...fullDelivery, payload: { data: "x".repeat(LIMITS.maxBotWebhookBytes + 1) } },
			{ ...fullDelivery, payload: 12345 },
			withGetter({ ...fullDelivery }, "status"),
		]);
	});

	it("validates AgentInfo with kind === 'bot', optional botId/botPermissionMode, and enforces triad separation", () => {
		const botAgentFull: AgentInfo = makeAgent({
			agentId: "b1",
			cwd: "/home/u/.pika-node/bots/bot_01JBOT0001/workspace",
			kind: "bot",
			botId: "bot_01JBOT0001",
			botPermissionMode: "propose-only",
		});
		const botAgentMinimal: AgentInfo = makeAgent({
			agentId: "b2",
			cwd: "/home/u/.pika-node/bots/bot_01JBOT0001/workspace",
			kind: "bot",
		});
		const botAgentWithRepo: AgentInfo = makeAgent({
			agentId: "b3",
			cwd: "/work/pika",
			kind: "bot",
			botId: "bot_01JBOT0001",
			botPermissionMode: "read-only",
			projectKey: "repo:https://github.com/org/pika",
			projectName: "pika",
			projectRoot: "/work/pika",
		});

		for (const valid of [botAgentFull, botAgentMinimal, botAgentWithRepo]) {
			expect(isAgentInfo(roundTrip(valid)), valid.agentId).toBe(true);
			expect(parseNodeMessage(roundTrip({ type: "agent.status", agent: valid }))).toEqual({
				ok: true,
				message: { type: "agent.status", agent: valid },
			});
			expect(parseNodeMessage(roundTrip({ type: "agent.created", agent: valid, clientNonce: "nonce-bot-1" }))).toEqual({
				ok: true,
				message: { type: "agent.created", agent: valid, clientNonce: "nonce-bot-1" },
			});
		}

		// Triad invariants: bot forbids conversationTools; agent/legacy/conversation forbid botId & botPermissionMode.
		const invalidAgentInfos: unknown[] = [
			{ ...botAgentFull, conversationTools: DEFAULT_CONVERSATION_TOOLS },
			{ ...botAgentFull, botId: "../escape" },
			{ ...botAgentFull, botPermissionMode: "sudo" },
			makeAgent({ kind: "agent", botId: "bot_1" }),
			makeAgent({ kind: "agent", botPermissionMode: "read-only" }),
			makeAgent({ botId: "bot_1" }),
			makeAgent({ botPermissionMode: "full-access" }),
			makeAgent({ kind: "conversation", botId: "bot_1" }),
			makeAgent({ kind: "conversation", botPermissionMode: "read-only" }),
		];
		for (const bad of invalidAgentInfos) {
			expect(isAgentInfo(bad), JSON.stringify(bad)).toBe(false);
			expect(parseNodeMessage({ type: "agent.status", agent: bad }).ok, JSON.stringify(bad)).toBe(false);
		}
	});

	it("strips retired selfdrive field on polymorphic agent.spawn via tolerant parsing", () => {
		const spawnWithRetiredSelfdrive = {
			type: "agent.spawn",
			id: "sd-1",
			profile: { kind: "coding", cwd: "/work/pika" },
			selfdrive: true,
		};
		expect(parseClientMessage(roundTrip(spawnWithRetiredSelfdrive))).toEqual({
			ok: true,
			message: {
				type: "agent.spawn",
				id: "sd-1",
				profile: { kind: "coding", cwd: "/work/pika" },
			},
		});
	});

	it("validates all bot.* E2E Node RPC requests and polymorphic bot agent.spawn", () => {
		const sampleImg = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
		const validRequests: Request<
			| "bot.list"
			| "bot.sync"
			| "agent.spawn"
			| "bot.run.trigger"
			| "bot.run.stop"
			| "bot.runs.list"
			| "bot.needs.list"
			| "bot.needs.resolve"
			| "bot.memory.read"
			| "bot.memory.write"
			| "bot.memory.undo"
		>[] = [
			{ type: "bot.list", id: "b-1" },
			{ type: "bot.sync", id: "b-2" },
			{ type: "bot.sync", id: "b-3", botId: "bot_01JBOT0001" },
			{ type: "agent.spawn", id: "b-4", profile: { kind: "bot", botId: "bot_01JBOT0001" } },
			{
				type: "agent.spawn",
				id: "b-5",
				profile: { kind: "bot", botId: "bot_01JBOT0001" },
				initialPrompt: { message: "Check latest CI run", images: [sampleImg] },
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				thinking: "high",
				serviceTier: "fast",
				language: "简体中文",
				clientNonce: "nonce-bot-chat-1",
			},
			{ type: "bot.run.trigger", id: "b-6", botId: "bot_01JBOT0001" },
			{ type: "bot.run.trigger", id: "b-7", botId: "bot_01JBOT0001", automationId: "auto_1", triggerKind: "cron", prompt: "Run sweep" },
			{ type: "bot.run.trigger", id: "b-8", botId: "bot_01JBOT0001", triggerKind: "interval" },
			{ type: "bot.run.trigger", id: "b-9", botId: "bot_01JBOT0001", triggerKind: "once" },
			{ type: "bot.run.trigger", id: "b-10", botId: "bot_01JBOT0001", triggerKind: "look_around" },
			{ type: "bot.run.trigger", id: "b-11", botId: "bot_01JBOT0001", triggerKind: "memory_upkeep" },
			{ type: "bot.run.stop", id: "b-12", botId: "bot_01JBOT0001", runId: "run_01JBOTRUN001" },
			{ type: "bot.runs.list", id: "b-13", botId: "bot_01JBOT0001" },
			{ type: "bot.runs.list", id: "b-14", botId: "bot_01JBOT0001", limit: 50 },
			{ type: "bot.needs.list", id: "b-15" },
			{ type: "bot.needs.list", id: "b-16", botId: "bot_01JBOT0001", status: "open" },
			{ type: "bot.needs.resolve", id: "b-17", botId: "bot_01JBOT0001", needId: "need_1", status: "resolved", resolution: "Merged PR #42" },
			{ type: "bot.needs.resolve", id: "b-18", botId: "bot_01JBOT0001", needId: "need_2", status: "dismissed" },
			{ type: "bot.memory.read", id: "b-19", botId: "bot_01JBOT0001" },
			{ type: "bot.memory.write", id: "b-20", botId: "bot_01JBOT0001", soulMd: "# Soul" },
			{ type: "bot.memory.write", id: "b-21", botId: "bot_01JBOT0001", memoryMd: "" },
			{ type: "bot.memory.write", id: "b-22", botId: "bot_01JBOT0001", soulMd: "# Soul", memoryMd: "# Memory" },
			{ type: "bot.memory.undo", id: "b-23", botId: "bot_01JBOT0001" },
		];

		for (const req of validRequests) {
			expect(parseClientMessage(roundTrip(req)), req.id).toEqual({ ok: true, message: req });
		}

		// Legacy bot.chat.spawn is removed.
		expect(parseClientMessage({ type: "bot.chat.spawn", id: "b-old", botId: "bot_1" }))
			.toEqual({ ok: false, reason: "unknown", type: "bot.chat.spawn", id: "b-old" });

		// Tolerant reader: unknown future fields on agent.spawn are cleanly stripped.
		expect(parseClientMessage({ type: "agent.spawn", id: "b-tol", profile: { kind: "bot", botId: "bot_1" }, selfdrive: true, futureOpt: 1 }))
			.toEqual({ ok: true, message: { type: "agent.spawn", id: "b-tol", profile: { kind: "bot", botId: "bot_1" } } });

		expectParsed(parseClientMessage, [], [
			{ type: "bot.list" }, // missing id
			{ type: "bot.sync", id: "x1", botId: "../escape" },
			{ type: "agent.spawn", id: "x2", profile: { kind: "bot" } }, // missing botId
			{ type: "agent.spawn", id: "x3", profile: { kind: "bot", botId: "../escape" } },
			{ type: "agent.spawn", id: "x4", profile: { kind: "bot", botId: "bot_1" }, initialPrompt: { message: "" } },
			{ type: "agent.spawn", id: "x5", profile: { kind: "bot", botId: "bot_1" }, provider: "anthropic" }, // provider requires model
			{ type: "agent.spawn", id: "x6", profile: { kind: "bot", botId: "bot_1" }, thinking: "turbo" },
			{ type: "agent.spawn", id: "x7", profile: { kind: "bot", botId: "bot_1" }, serviceTier: "ultra" },
			{ type: "agent.spawn", id: "x7b", profile: { kind: "bot", botId: "bot_1" }, language: "" },
			{ type: "agent.spawn", id: "x7c", profile: { kind: "bot", botId: "bot_1" }, language: "reset" },
			{ type: "agent.spawn", id: "x7d", profile: { kind: "bot", botId: "bot_1" }, language: "DEFAULT" },
			{ type: "agent.spawn", id: "x7e", profile: { kind: "bot", botId: "bot_1" }, language: "English\n" },
			{ type: "agent.spawn", id: "x7f", profile: { kind: "bot", botId: "bot_1" }, language: "x".repeat(41) },
			{ type: "agent.spawn", id: "x8", profile: { kind: "bot", botId: "bot_1" }, initialPrompt: { message: "hi", images: Array.from({ length: LIMITS.maxAgentImages + 1 }, () => sampleImg) } },
			{ type: "bot.run.trigger", id: "x9", botId: "bot_1", triggerKind: "chat" },
			{ type: "bot.run.trigger", id: "x10", botId: "bot_1", triggerKind: "webhook" },
			{ type: "bot.run.trigger", id: "x11", botId: "bot_1", triggerKind: "chatroom" },
			{ type: "bot.run.trigger", id: "x12", botId: "bot_1", prompt: "   \n\t " },
			{ type: "bot.run.stop", id: "x13", botId: "bot_1" },
			{ type: "bot.run.stop", id: "x14", botId: "bot_1", runId: "../escape" },
			{ type: "bot.runs.list", id: "x15", botId: "bot_1", limit: 0 },
			{ type: "bot.runs.list", id: "x16", botId: "bot_1", limit: LIMITS.maxBotPageLimit + 1 },
			{ type: "bot.needs.list", id: "x17", status: "closed" },
			{ type: "bot.needs.resolve", id: "x18", botId: "bot_1", needId: "need_1", status: "open" },
			{ type: "bot.needs.resolve", id: "x19", botId: "bot_1", status: "resolved" },
			{ type: "bot.memory.read", id: "x20" },
			{ type: "bot.memory.write", id: "x21", botId: "bot_1" }, // must provide soulMd or memoryMd
			{ type: "bot.memory.write", id: "x22", botId: "bot_1", memoryMd: "x".repeat(LIMITS.maxBotMemoryBytes + 1) },
			{ type: "bot.memory.undo", id: "x23", botId: "../bad" },
		]);

		// Verify typed Results shapes and memory guards + reply parsing.
		const bot = makeBot();
		const run = makeRun();
		const need = makeNeed({ status: "resolved", resolution: "Done", resolvedAt: LATER_MS });
		const botAgent = makeAgent({ kind: "bot", botId: bot.id, botPermissionMode: bot.permissionMode });
		const spawnRes: AgentSpawnResult = { agent: botAgent, clientNonce: "nonce-bot-chat-1", attached: true, promptAccepted: true };
		const memSnap: BotMemorySnapshot = { soulMd: "# Soul", memoryMd: "# Memory", hasUndo: true };
		const memUndo: BotMemoryUndoResult = { memoryMd: "# Prior Memory", hasUndo: false };

		const typedResults: {
			"bot.list": Results["bot.list"];
			"bot.sync": Results["bot.sync"];
			"agent.spawn": Results["agent.spawn"];
			"bot.run.trigger": Results["bot.run.trigger"];
			"bot.run.stop": Results["bot.run.stop"];
			"bot.runs.list": Results["bot.runs.list"];
			"bot.needs.list": Results["bot.needs.list"];
			"bot.needs.resolve": Results["bot.needs.resolve"];
			"bot.memory.read": Results["bot.memory.read"];
			"bot.memory.write": Results["bot.memory.write"];
			"bot.memory.undo": Results["bot.memory.undo"];
		} = {
			"bot.list": { bots: [bot] },
			"bot.sync": { synced: 3 },
			"agent.spawn": spawnRes,
			"bot.run.trigger": { run },
			"bot.run.stop": { ok: true },
			"bot.runs.list": { runs: [run] },
			"bot.needs.list": { needs: [need] },
			"bot.needs.resolve": { need },
			"bot.memory.read": memSnap,
			"bot.memory.write": memSnap,
			"bot.memory.undo": memUndo,
		};

		for (const [k, result] of Object.entries(typedResults)) {
			expect(parseNodeMessage(roundTrip({ type: "reply", id: `res-${k}`, result })).ok, k).toBe(true);
		}
		expectPred(isBotMemorySnapshot, [roundTrip(memSnap), { soulMd: "", memoryMd: "", hasUndo: false }], [
			null, { soulMd: "# S", hasUndo: true }, { soulMd: "# S", memoryMd: "# M", hasUndo: "yes" },
			{ soulMd: "x".repeat(LIMITS.maxBotMemoryBytes + 1), memoryMd: "", hasUndo: false },
		]);
		expectPred(isBotMemoryUndoResult, [roundTrip(memUndo), { memoryMd: "", hasUndo: true }], [
			null, { memoryMd: "# M" }, { memoryMd: 123, hasUndo: false },
			{ memoryMd: "x".repeat(LIMITS.maxBotMemoryBytes + 1), hasUndo: false },
		]);
	});

	it("validates additive bot.updated, bot.run.updated, and bot.need.updated Node events with N/N-1 tolerance", () => {
		const bot = makeBot();
		const run = makeRun();
		const need = makeNeed();
		const events: NodeEvent[] = [
			{ type: "bot.updated", bot },
			{ type: "bot.run.updated", run },
			{ type: "bot.need.updated", need },
		];

		for (const ev of events) {
			expect(parseNodeMessage(roundTrip(ev))).toEqual({ ok: true, message: ev });
		}

		// Tolerant reader: unknown future fields on event envelope are stripped; unknown inner fields are accepted & preserved.
		const tolBot = parseNodeMessage(roundTrip({ type: "bot.updated", futureOuter: 1, bot: { ...bot, futureInner: "v2" } }));
		expect(tolBot).toEqual({ ok: true, message: { type: "bot.updated", bot: { ...bot, futureInner: "v2" } } });
		const tolRun = parseNodeMessage(roundTrip({ type: "bot.run.updated", futureOuter: 1, run: { ...run, futureInner: "v2" } }));
		expect(tolRun).toEqual({ ok: true, message: { type: "bot.run.updated", run: { ...run, futureInner: "v2" } } });
		const tolNeed = parseNodeMessage(roundTrip({ type: "bot.need.updated", futureOuter: 1, need: { ...need, futureInner: "v2" } }));
		expect(tolNeed).toEqual({ ok: true, message: { type: "bot.need.updated", need: { ...need, futureInner: "v2" } } });

		expectParsed(parseNodeMessage, [], [
			{ type: "bot.updated" },
			{ type: "bot.updated", bot: { ...bot, slug: "INVALID SLUG" } },
			{ type: "bot.run.updated", run: { ...run, status: "bogus" } },
			{ type: "bot.need.updated", need: { ...need, kind: "bogus" } },
			withGetter({ type: "bot.updated" }, "bot"),
			withGetter({ type: "bot.run.updated" }, "run"),
			withGetter({ type: "bot.need.updated" }, "need"),
		]);

		// N / N-1 compatibility: an older daemon lacking `"bot"` answers `"unsupported"` cleanly by id.
		const unsupportedReply = { type: "reply", id: "bot-old-1", error: { code: "unsupported", message: "unknown request bot.list" } };
		expect(parseNodeMessage(roundTrip(unsupportedReply))).toEqual({ ok: true, message: unsupportedReply });

		// Unknown future bot notification type parses cleanly as `reason: "unknown"` (never fatal).
		expect(parseNodeMessage({ type: "bot.webhook.received", botId: bot.id }))
			.toEqual({ ok: false, reason: "unknown", type: "bot.webhook.received" });
	});

	it("validates additive AgentInfo.botTriggerKind strictly for kind: 'bot' and exports canonical leaf guards", () => {
		for (const triggerKind of BOT_TRIGGER_KINDS) {
			const botAgent = makeAgent({
				kind: "bot",
				botId: "bot_1",
				botPermissionMode: "propose-only",
				botTriggerKind: triggerKind,
			});
			expect(isAgentInfo(roundTrip(botAgent)), triggerKind).toBe(true);
			expect(parseNodeMessage(roundTrip({ type: "agent.created", agent: botAgent })).ok, triggerKind).toBe(true);
		}
		// Omitted botTriggerKind remains valid for N-1 daemons
		expect(isAgentInfo(roundTrip(makeAgent({ kind: "bot", botId: "bot_1", botPermissionMode: "read-only" })))).toBe(true);

		// Forbidden on non-bot kinds and invalid values rejected
		expect(isAgentInfo(makeAgent({ kind: "agent", botTriggerKind: "chat" } as never))).toBe(false);
		expect(isAgentInfo(makeAgent({ kind: "conversation", botTriggerKind: "chat" } as never))).toBe(false);
		expect(isAgentInfo(makeAgent({ botTriggerKind: "chat" } as never))).toBe(false);
		expect(isAgentInfo(makeAgent({ kind: "bot", botId: "bot_1", botTriggerKind: "bogus" } as never))).toBe(false);

		// Canonical leaf validators used by pika-node sanitization
		expect(isAgentModelId("anthropic/claude-sonnet-4-5")).toBe(true);
		expect(isAgentModelId("claude-sonnet-4-5")).toBe(true);
		expect(isAgentModelId("bad model with space")).toBe(false);
		expect(isAgentModelId("foo/../bar")).toBe(false);
		expect(isAgentThinkingLevel("medium")).toBe(true);
		expect(isAgentThinkingLevel("turbo")).toBe(false);
		expect(isSafeBranch("bot/fix-1")).toBe(true);
		expect(isSafeBranch("-leading-dash")).toBe(false);
		expect(isSafeId("bot_01JABC")).toBe(true);
		expect(isSafeId("../escape")).toBe(false);
		expect(isBotSlug("repo-gardener")).toBe(true);
		expect(isBotSlug("Bad Slug")).toBe(false);
		expect(isUnixMs(NOW_MS)).toBe(true);
		expect(isUnixMs("not-a-timestamp")).toBe(false);
	});
});
