import { describe, expect, it } from "vitest";
import type { BotConversationSummary, CloudBotAutomation, CloudBotRecord, CloudBotWebhook } from "../src/lib/api";
import type { AgentInfo, AttentionItem, BotNeedRecord } from "../src/nodes/contract";
import { LAYOUT_DEFAULTS, LAYOUT_KEY, loadLayout, saveLayout } from "../src/nodes/layout";
import {
	agentsOfConversation,
	automationTimeLabel,
	type BotAttentionFeed,
	botFaceSlots,
	controlledAgents,
	conversationGroup,
	conversationTitle,
	homeIdempotencyKey,
	isBotConversation,
	needTitle,
	normalizeNeed,
	resolveHomeConversation,
	scheduledFailureAutomationId,
	selectBotActivity,
	selectBotNeeds,
	webhookTimeLabel,
} from "../src/nodes/workspace/bots/botActivity";
import { makeAgent, makeNodeView } from "./support/workspace";

const T = 1_700_000_000_000;
const RECEIPT = "whr_01JABCDEFGHJKMNPQRSTVWXYZ0";

const bot = (overrides: Partial<CloudBotRecord> = {}): CloudBotRecord => ({
	id: "bot-a",
	slug: "pika-dev",
	name: "Pika Dev",
	enabled: true,
	paused: false,
	createdAt: T,
	updatedAt: T,
	openNeedsCount: 0,
	...overrides,
});
const item = (itemId: string, overrides: Partial<AttentionItem> = {}): AttentionItem => ({
	id: itemId,
	itemId,
	kind: "bot_need",
	source: "pika",
	state: "open",
	priority: "normal",
	attentionSeq: 1,
	projRev: 1,
	botId: "bot-a",
	createdAt: T,
	updatedAt: T,
	...overrides,
});
const feed = (items: AttentionItem[], overrides: Partial<BotAttentionFeed> = {}): BotAttentionFeed => ({
	items,
	loading: false,
	error: null,
	unsupported: false,
	refresh: () => undefined,
	...overrides,
});
const conv = (id: string, overrides: Partial<BotConversationSummary> = {}): BotConversationSummary => ({
	id,
	botId: "bot-a",
	ownerKind: "bot_persistent",
	trustClass: "owner_trusted",
	lifecycleState: "active",
	archived: false,
	status: "idle",
	createdAt: T,
	updatedAt: T,
	...overrides,
});
const controlled = (id: string, conversationId: string | undefined, overrides: Partial<AgentInfo> = {}): AgentInfo =>
	makeAgent(id, {
		runState: "running",
		controller: {
			actor: "actor:bot:bot-a",
			actorKind: "bot",
			botId: "bot-a",
			controllerGeneration: 1,
			...(conversationId ? { conversationId } : {}),
		},
		...overrides,
	});

describe("what waits for the owner", () => {
	it("keeps the oldest of 101 open items first and counts all of them", () => {
		const items = Array.from({ length: 101 }, (_, i) => item(`n-${i}`, { createdAt: T - i * 1_000 }));
		const view = selectBotNeeds(feed([...items, item("other", { botId: "bot-b" }), item("closed", { state: "resolved" })]), bot());
		expect(view).toMatchObject({ count: 101, complete: true, loading: false, error: null });
		expect(view.items).toHaveLength(101);
		expect(view.items[0]?.itemId).toBe("n-100");
	});

	it.each([
		["loading", { loading: true }],
		["failed", { error: "offline" }],
		["unsupported", { unsupported: true }],
	])("keeps the count of the server while the feed is %s", (_, state) => {
		const detail = [
			{ id: "late", botId: "bot-a", kind: "question", title: "Late", status: "open", createdAt: T },
			{ id: "early", botId: "bot-a", kind: "question", title: "Early", status: "open", createdAt: T - 1 },
			{ id: "done", botId: "bot-a", kind: "question", title: "Done", status: "resolved", createdAt: T - 2 },
		] satisfies BotNeedRecord[];
		const view = selectBotNeeds(feed([item("partial")], state), bot({ openNeedsCount: 140 }), detail);
		expect(view.count).toBe(140);
		expect(view.complete).toBe(false);
		expect(view.items.map((need) => need.itemId)).toEqual(["early", "late"]);
	});

	it("reads both shapes, also an approval without title, body and metadata", () => {
		const need = normalizeNeed(item("a-1", { kind: "host_approval", title: null, body: null, metadata: null, convId: "c-1" }));
		expect(need).toEqual({
			itemId: "a-1",
			botId: "bot-a",
			kind: "host_approval",
			open: true,
			state: "open",
			convId: "c-1",
			metadata: {},
			createdAt: T,
		});
		expect(normalizeNeed({ id: "n", botId: "bot-a", kind: "proposal", title: "T", status: "dismissed", createdAt: T })).toMatchObject({
			itemId: "n",
			open: false,
			state: "dismissed",
		});
	});
});

describe("agents and activity", () => {
	it("takes agents by their controller and leaves out archived and human ones", () => {
		const nodes = [
			makeNodeView("mac", [
				controlled("one", "c-1"),
				controlled("suffix", undefined, { controller: { actor: "actor:bot:bot-b", actorKind: "bot", controllerGeneration: 1 } }),
				controlled("old", "c-1", { archived: true }),
				makeAgent("mine", { runState: "running" }),
			]),
			makeNodeView("away", [controlled("one", "c-2", { runState: "idle" })], { ready: false }),
		];
		expect(controlledAgents(nodes).map(({ key, botId, online, working }) => [key, botId, online, working])).toEqual([
			["mac\u0000one", "bot-a", true, true],
			["mac\u0000suffix", "bot-b", true, true],
			["away\u0000one", "bot-a", false, false],
		]);
	});

	it("never says that a chat waits for the agent of another conversation", () => {
		const agents = controlledAgents([
			makeNodeView("mac", [
				controlled("here", "c-1"),
				controlled("there", "c-2"),
				controlled("rest", "c-1", { runState: "idle" }),
				controlled("loose", undefined),
			]),
		]);
		expect(agentsOfConversation(agents, "c-1").map((entry) => entry.agent.agentId)).toEqual(["here"]);
		expect(agentsOfConversation(agents, undefined)).toEqual([]);
	});

	it("counts working conversations and agents once, and only those of this Bot", () => {
		const agents = controlledAgents([
			makeNodeView("mac", [controlled("a", "c-1", { updatedAt: T + 5 }), controlled("b", "c-1", { runState: "idle" })]),
		]);
		const running = conv("c-1", { status: "running", lastTurnAt: T + 9 });
		const list = [running, running, conv("c-2", { status: "queued" }), conv("c-3"), conv("x", { botId: "bot-b", status: "running" })];
		expect(selectBotActivity(bot(), list, agents)).toMatchObject({
			workingCount: 3,
			workingAgentCount: 1,
			lastActivityAt: T + 9,
			face: "delegating",
		});
		expect(selectBotActivity(bot(), list, []).face).toBe("working");
		expect(selectBotActivity(bot({ paused: true }), [conv("c-3")], []).face).toBe("paused");
		const quiet = selectBotActivity(bot(), [], []);
		expect(quiet.face).toBe("idle");
		expect(quiet.lastActivityAt).toBeUndefined();
	});

	it("gives ten Bots ten faces, whatever order they come in", () => {
		const bots = Array.from({ length: 10 }, (_, i) => ({ id: `bot-${i}`, createdAt: T + (i % 3) }));
		const slots = botFaceSlots(bots);
		expect(new Set(slots.values()).size).toBe(10);
		expect(botFaceSlots([...bots].reverse())).toEqual(slots);
		expect(new Set(botFaceSlots(Array.from({ length: 25 }, (_, i) => ({ id: `b${i}`, createdAt: i }))).values()).size).toBe(25);
	});
});

describe("conversations", () => {
	const never = [
		conv("schedule", { logicalKey: "auto:a-1", updatedAt: T + 90 }),
		conv("fresh", { ownerKind: "bot_automated", updatedAt: T + 90 }),
		conv("hook", { logicalKey: `hook:${RECEIPT}`, ownerKind: "bot_automated", trustClass: "untrusted_external", updatedAt: T + 90 }),
		conv("room", { logicalKey: "room:dev:owner_trusted", updatedAt: T + 90 }),
		conv("doc", { logicalKey: "doc:d-1", updatedAt: T + 90 }),
		conv("scoped", { projectId: "p-1", updatedAt: T + 90 }),
		conv("assigned", { logicalKey: "direct:bot-a:p-1", projectId: "p-1", updatedAt: T + 90 }),
		conv("archived", { archived: true, updatedAt: T + 90 }),
		conv("sealed", { lifecycleState: "sealed", updatedAt: T + 90 }),
		conv("foreign", { botId: "bot-b", updatedAt: T + 90 }),
	];

	it("finds the home chat by its exact key only, and never takes a chat, a retry or a run for it", () => {
		const keyless = [
			conv("new-chat", { name: "Why is main red?", lastTurnAt: T + 99 }),
			conv("retry", { name: null, lastTurnAt: T + 99 }),
			conv("run", { name: "Morning sweep", lastTurnAt: T + 99 }),
		];
		expect(resolveHomeConversation("bot-a", [...never, ...keyless])).toBeUndefined();
		const home = conv("home", { logicalKey: "direct:bot-a" });
		expect(resolveHomeConversation("bot-a", [...never, ...keyless, home])?.id).toBe("home");
		expect(
			resolveHomeConversation("bot-a", [
				{ ...home, archived: true },
				{ ...home, lifecycleState: "sealed" },
			]),
		).toBeUndefined();
		// Two can share the key after one was taken out of the archive. The server then uses the oldest.
		const later = conv("later", { logicalKey: "direct:bot-a", createdAt: T + 5, lastTurnAt: T + 99 });
		expect(resolveHomeConversation("bot-a", [later, home])?.id).toBe("home");
	});

	it("groups by the keys that the server writes", () => {
		expect(Object.fromEntries(never.slice(0, 7).map((c) => [c.id, conversationGroup(c)]))).toEqual({
			schedule: "automations",
			fresh: "automations",
			hook: "automations",
			room: "rooms",
			doc: "documents",
			scoped: "direct",
			assigned: "direct",
		});
		expect([
			isBotConversation({ ownerKind: "human" }),
			isBotConversation({ ownerKind: "bot_automated" }),
			isBotConversation({ botId: "b" }),
		]).toEqual([false, true, true]);
	});

	it("names conversations without showing a receipt", () => {
		expect(conversationTitle(conv("h", { name: `Webhook ${RECEIPT}`, logicalKey: `hook:${RECEIPT}` }))).toBe("Webhook");
		expect(conversationTitle(conv("h", { name: "GitHub main push", logicalKey: `hook:${RECEIPT}` }))).toBe("GitHub main push");
		expect(conversationTitle(conv("d", { name: "Webhook replay" }))).toBe("Webhook replay");
		expect(conversationTitle(conv("r", { logicalKey: "room:dev:owner_trusted" }))).toBe("#dev");
	});

	it("has one valid idempotency key per Bot", () => {
		expect(homeIdempotencyKey("bot-a")).toBe(homeIdempotencyKey("bot-a"));
		// A Bot's id has up to 128 characters in the protocol, the header at most 128 as well.
		const longest = [homeIdempotencyKey(`${"b".repeat(127)}1`), homeIdempotencyKey(`${"b".repeat(127)}2`)];
		expect(new Set(longest).size).toBe(2);
		for (const key of [...longest, homeIdempotencyKey("bot-a")]) expect(key).toMatch(/^[\x21-\x7e]{1,128}$/);
	});
});

describe("words", () => {
	const auto = (overrides: Partial<CloudBotAutomation> = {}): CloudBotAutomation => ({
		id: "a-1",
		botId: "bot-a",
		name: "Staging digest",
		prompt: "",
		triggerKind: "cron",
		enabled: true,
		createdAt: T,
		updatedAt: T,
		...overrides,
	});
	const failure = (metadata: Record<string, unknown>) =>
		normalizeNeed(item("f", { kind: "bot_failure", title: "Scheduled bot run failed", metadata }));

	it("names the automation that failed, and no webhook as one", () => {
		const schedule = failure({ sourceKind: "schedule", automationId: "a-1" });
		expect(scheduledFailureAutomationId(schedule)).toBe("a-1");
		expect(needTitle(schedule, [auto()])).toBe("Staging digest failed");
		expect(needTitle(schedule)).toBe("Scheduled bot run failed");
		expect(scheduledFailureAutomationId(failure({ sourceKind: "webhook", webhookId: "w", automationId: "a-1" }))).toBeUndefined();
	});

	it("says what an approval would do instead of the name of the tool", () => {
		const approval = (title: string | null) =>
			needTitle(
				normalizeNeed(
					item("a", {
						kind: "host_approval",
						title,
						toolName: "cloud_mcp_call",
						targetSummary: "Call remote MCP github/create_pull_request",
					}),
				),
			);
		expect(approval("Approve cloud_mcp_call")).toBe("Call remote MCP github/create_pull_request");
		expect(approval(null)).toBe("Call remote MCP github/create_pull_request");
		expect(approval("Open a pull request")).toBe("Open a pull request");
	});

	it("shortens the next run to what the row needs", () => {
		const now = new Date(2026, 0, 5, 7, 0).getTime(); // A Monday.
		const label = (at: Date, overrides: Partial<CloudBotAutomation> = {}) =>
			automationTimeLabel(auto({ nextRunAt: at.getTime(), ...overrides }), now);
		expect(label(new Date(2026, 0, 5, 9, 0))).toBe("9 AM");
		expect(label(new Date(2026, 0, 6, 0, 5))).toBe("12:05 AM");
		expect(label(new Date(2026, 0, 5, 13, 30))).toBe("1:30 PM");
		expect(label(new Date(2026, 0, 8, 9, 0))).toBe("Thu");
		expect(label(new Date(2026, 1, 2, 9, 0))).toBe("Feb 2");
		expect(label(new Date(2026, 0, 5, 9, 0), { enabled: false })).toBe("Paused");
		expect(automationTimeLabel(auto(), now)).toBe("");
	});

	it("names the one event of a webhook", () => {
		const hook = (overrides: Partial<CloudBotWebhook>): CloudBotWebhook => ({
			id: "w",
			botId: "bot-a",
			name: "GitHub",
			provider: "github",
			enabled: true,
			createdAt: T,
			updatedAt: T,
			...overrides,
		});
		expect(webhookTimeLabel(hook({ eventFilter: { events: ["push"] } }))).toBe("On push");
		expect(webhookTimeLabel(hook({ eventFilter: { events: ["push", "release"] } }))).toBe("Webhook");
		expect(webhookTimeLabel(hook({ enabled: false }))).toBe("Paused");
	});
});

describe("layout of the Bots view", () => {
	it("keeps the owner's choices and tolerates what is broken", () => {
		const store = new Map<string, string>();
		const storage = {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => void store.set(key, value),
		};
		expect(loadLayout(storage)).toMatchObject({ botHomeOpen: true, expandedBots: [] });
		saveLayout({ ...LAYOUT_DEFAULTS, botHomeOpen: false, expandedBots: ["bot-a", "bot-b"] }, storage);
		expect(loadLayout(storage)).toMatchObject({ botHomeOpen: false, expandedBots: ["bot-a", "bot-b"] });
		store.set([...store.keys()][0] ?? LAYOUT_KEY, JSON.stringify({ botHomeOpen: "no", expandedBots: ["bot-a", 3, "bot-a", ""] }));
		expect(loadLayout(storage)).toMatchObject({ botHomeOpen: true, expandedBots: ["bot-a"] });
	});
});
