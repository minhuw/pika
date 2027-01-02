/**
 * What a Bot does and what waits for the owner, as pure selectors over the live attention feed, the conversation list
 * and the agents of the connected machines. Nothing here fetches, and nothing here guesses: a feed that is not ready
 * never replaces the count of the server.
 */
import type { BotConversationSummary, CloudBotAutomation, CloudBotRecord, CloudBotWebhook } from "../../../lib/api";
import type { NodeView } from "../../client";
import type {
	AgentInfo,
	AttentionItem,
	BotNeedRecord,
	Question,
	QuestionAgent,
	QuestionDelivery,
	QuestionItem,
	QuestionUnused,
} from "../../contract";
import { isOpenAttentionItem, type LostAttentionItem, sortAttentionItems } from "../../useAttention";
import { deriveAgentActor } from "../cloudCollaboration";
import { agentRawSection } from "../inbox";
import { isBotPaused, needKindLabel } from "./types";

// ---------------------------------------------------------------------------
// What waits for the owner
// ---------------------------------------------------------------------------

/** Payload carried by `onResolveNeed`: `{ answers?, from }` for question answer/dismiss, optional text otherwise. */
export type NeedResolvePayload = string | { readonly answers?: readonly string[]; readonly from: string };

export interface BotNeedItem {
	itemId: string;
	botId: string | null;
	kind: string;
	open: boolean;
	state: string;
	title?: string;
	body?: string;
	targetSummary?: string;
	toolName?: string;
	convId?: string;
	docId?: string;
	metadata: Record<string, unknown>;
	resolution?: string;
	questions?: readonly Question[];
	answers?: readonly string[];
	answeredFrom?: string;
	delivery?: QuestionDelivery;
	item?: QuestionItem;
	agent?: QuestionAgent;
	unused?: QuestionUnused;
	/** Kept after a 409 conflict (lost answer or cancelled approval) until dismissed. */
	lost?: boolean;
	lostCode?: string;
	lostMessage?: string;
	createdAt: number;
	resolvedAt?: number;
}

export interface BotAttentionFeed {
	items: readonly AttentionItem[];
	lost?: readonly LostAttentionItem[];
	loading: boolean;
	error: string | null;
	unsupported: boolean;
	refresh: () => unknown;
	forget?: (itemId: string) => void;
}

export interface BotNeedsView {
	items: readonly BotNeedItem[];
	/** All open items of the Bot; may be higher than `items.length` while `complete` is false. */
	count: number;
	/** `items` are all open items, not a part of them. */
	complete: boolean;
	loading: boolean;
	error: string | null;
}

/** Both shapes at once: what only one of them has is optional. */
type NeedRow = Partial<Omit<AttentionItem, "kind" | "status">> &
	Pick<BotNeedRecord, "id" | "createdAt"> & { kind: string; status?: string };

/** The live feed says `state` and `itemId`, a Bot's detail `status` and `id`. This is the only place that knows it. */
export function normalizeNeed(raw: AttentionItem | BotNeedRecord): BotNeedItem {
	const row: NeedRow = raw;
	const state = row.state ?? row.status ?? "unknown";
	const metadata = row.metadata ?? {};
	const failureConvId =
		row.kind === "bot_failure" && typeof metadata.conversationId === "string" && metadata.conversationId.trim()
			? metadata.conversationId.trim()
			: undefined;
	const convId = row.convId || failureConvId;
	return {
		itemId: row.itemId ?? row.id,
		botId: row.botId ?? null,
		kind: row.kind,
		open: state === "open",
		state,
		...(row.title ? { title: row.title } : {}),
		...(row.body ? { body: row.body } : {}),
		...(row.targetSummary ? { targetSummary: row.targetSummary } : {}),
		...(row.toolName ? { toolName: row.toolName } : {}),
		...(convId ? { convId } : {}),
		...(row.docId ? { docId: row.docId } : {}),
		metadata,
		...(row.resolution ? { resolution: row.resolution } : {}),
		...(row.questions ? { questions: row.questions } : {}),
		...(row.answers ? { answers: row.answers } : {}),
		...(row.answeredFrom ? { answeredFrom: row.answeredFrom } : {}),
		...(row.delivery ? { delivery: row.delivery } : {}),
		...(row.item ? { item: row.item } : {}),
		...(row.agent ? { agent: row.agent } : {}),
		...(row.unused ? { unused: row.unused } : {}),
		createdAt: row.createdAt,
		...(typeof row.resolvedAt === "number" ? { resolvedAt: row.resolvedAt } : {}),
	};
}

const byLongestWait = (a: BotNeedItem, b: BotNeedItem): number =>
	a.createdAt - b.createdAt || (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0);

const feedReady = (feed: BotAttentionFeed): boolean => !feed.loading && feed.error === null && !feed.unsupported;

function lostNeedsOf(feed: BotAttentionFeed | undefined, botId: string, openIds: ReadonlySet<string>): BotNeedItem[] {
	const out: BotNeedItem[] = [];
	for (const entry of feed?.lost ?? []) {
		if (entry.item.botId !== botId || openIds.has(entry.item.itemId)) continue;
		out.push({
			...normalizeNeed(entry.item),
			lost: true,
			...(entry.code ? { lostCode: entry.code } : {}),
			...(entry.message ? { lostMessage: entry.message } : {}),
		});
	}
	return out.sort(byLongestWait);
}

/**
 * The open items of one Bot, the longest wait first. Only a ready feed holds all of them. Before that the rows come from
 * the Bot's detail, which has at most 100 of any state, so the count stays the one of the server.
 * Lost 409 rows are appended for display, never counted in `count`.
 */
export function selectBotNeeds(
	feed: BotAttentionFeed | undefined,
	bot: Pick<CloudBotRecord, "id" | "openNeedsCount">,
	detailNeeds: readonly BotNeedRecord[] = [],
): BotNeedsView {
	if (feed && feedReady(feed)) {
		const openItems = sortAttentionItems(feed.items.filter((item) => item.botId === bot.id && isOpenAttentionItem(item))).map(normalizeNeed);
		const openIds = new Set(openItems.map((need) => need.itemId));
		const lostItems = lostNeedsOf(feed, bot.id, openIds);
		return { items: [...openItems, ...lostItems], count: openItems.length, complete: true, loading: false, error: null };
	}
	const openItems = detailNeeds
		.map(normalizeNeed)
		.filter((need) => need.open)
		.sort(byLongestWait);
	const openIds = new Set(openItems.map((need) => need.itemId));
	const lostItems = lostNeedsOf(feed, bot.id, openIds);
	return {
		items: [...openItems, ...lostItems],
		count: bot.openNeedsCount ?? 0,
		complete: false,
		loading: feed?.loading ?? false,
		error: feed?.error ?? null,
	};
}

/** Item numbers that currently have an open question waiting for the owner. */
export function askingItemNosOf(needs: readonly BotNeedItem[]): ReadonlySet<number> {
	const out = new Set<number>();
	for (const need of needs) {
		if (need.open && (need.kind === "bot_question" || need.kind === "agent_question") && need.item) {
			out.add(need.item.no);
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// Agents that a Bot controls
// ---------------------------------------------------------------------------

export interface ControlledAgent {
	key: string;
	nodeId: string;
	nodeName: string;
	online: boolean;
	agent: AgentInfo;
	botId: string;
	conversationId?: string;
	working: boolean;
	at?: number;
}

/** Agents that a Bot controls now, on the machines this device sees. An agent that the owner took over is not one. */
export function controlledAgents(nodes: readonly NodeView[]): ControlledAgent[] {
	const found: ControlledAgent[] = [];
	for (const node of nodes) {
		for (const agent of node.agents ?? []) {
			if (agent.archived) continue;
			const actor = deriveAgentActor(agent);
			if (actor.kind !== "bot" || !actor.botId) continue;
			const conversationId = agent.controller?.conversationId;
			const at = agent.updatedAt ?? agent.createdAt;
			found.push({
				key: `${node.info.id}\u0000${agent.agentId}`,
				nodeId: node.info.id,
				nodeName: node.info.name,
				online: node.link.kind === "ready",
				agent,
				botId: actor.botId,
				...(conversationId ? { conversationId } : {}),
				working: agentRawSection(agent) === "working",
				...(at !== undefined ? { at } : {}),
			});
		}
	}
	return found;
}

/** The agents that this conversation waits for, and none of a schedule or of another chat. */
export function agentsOfConversation(agents: readonly ControlledAgent[], convId: string | undefined): ControlledAgent[] {
	if (!convId) return [];
	return agents.filter((entry) => entry.working && entry.conversationId === convId);
}

// ---------------------------------------------------------------------------
// What a Bot does
// ---------------------------------------------------------------------------

export function isBotConversation(conv: { ownerKind?: string; botId?: string | null }): boolean {
	return Boolean(conv.botId) || conv.ownerKind?.startsWith("bot_") === true;
}

export function isWorkingConversation(conv: { status?: string }): boolean {
	return conv.status === "running" || conv.status === "queued";
}

export type BotFaceState = "idle" | "working" | "delegating" | "paused";

export interface BotActivity {
	/** Only those that work. */
	conversations: readonly BotConversationSummary[];
	/** Only those that work. */
	agents: readonly ControlledAgent[];
	workingCount: number;
	workingAgentCount: number;
	lastActivityAt?: number;
	face: BotFaceState;
}

const conversationAt = (conv: BotConversationSummary): number | undefined => conv.lastTurnAt ?? conv.updatedAt ?? conv.createdAt;

/** Work that still runs shows also on a paused Bot: a pause drains, it does not stop at once. */
export function selectBotActivity(
	bot: CloudBotRecord,
	conversations: readonly BotConversationSummary[],
	agents: readonly ControlledAgent[],
): BotActivity {
	const ownConversations = [...new Map(conversations.filter((conv) => conv.botId === bot.id).map((conv) => [conv.id, conv])).values()];
	const ownAgents = agents.filter((entry) => entry.botId === bot.id);
	const workingConversations = ownConversations.filter(isWorkingConversation);
	const workingAgents = ownAgents.filter((entry) => entry.working);
	const times = [...ownConversations.map(conversationAt), ...ownAgents.map((entry) => entry.at)].filter((at) => at !== undefined);
	return {
		conversations: workingConversations,
		agents: workingAgents,
		workingCount: workingConversations.length + workingAgents.length,
		workingAgentCount: workingAgents.length,
		...(times.length > 0 ? { lastActivityAt: Math.max(...times) } : {}),
		face: workingAgents.length > 0 ? "delegating" : workingConversations.length > 0 ? "working" : isBotPaused(bot) ? "paused" : "idle",
	};
}

/** The tiles of an avatar sheet. */
const FACE_SLOTS = 25;

/** A tile for each Bot in order of creation. A hash of the id would give two of ten Bots the same face with 88 %. */
export function botFaceSlots(bots: readonly Pick<CloudBotRecord, "id" | "createdAt">[]): ReadonlyMap<string, number> {
	const ordered = [...bots].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return new Map(ordered.map((bot, index) => [bot.id, index % FACE_SLOTS]));
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

export type BotConversationGroup = "direct" | "automations" | "rooms" | "documents";

/**
 * The keys that `workers/pika-edge/src/durable_object.rs` writes: `direct:<bot>` and `direct:<bot>:<project>`,
 * `auto:<automation>`, `hook:<receipt>`, `room:<room>:<trust>`, `doc:<document>`. Chats from the web and fresh scheduled
 * runs have none; the owner kind tells them apart.
 */
export function conversationGroup(conv: BotConversationSummary): BotConversationGroup {
	const key = conv.logicalKey ?? "";
	if (key.startsWith("auto:") || key.startsWith("hook:")) return "automations";
	if (key.startsWith("room:")) return "rooms";
	if (key.startsWith("doc:")) return "documents";
	if (key.startsWith("direct:")) return "direct";
	return conv.ownerKind === "bot_automated" ? "automations" : "direct";
}

export function homeLogicalKey(botId: string): string {
	return `direct:${botId}`;
}

/**
 * The same key in every tab, so that two of them cannot create two home chats. The server takes 1 to 128 printable ASCII
 * characters, as many as an id may have, so there is no room for a prefix. It keeps a key for 24 hours, also after the
 * conversation is deleted: it then answers 410.
 */
export function homeIdempotencyKey(botId: string): string {
	return botId;
}

const isOpenChat = (conv: BotConversationSummary): boolean => conv.lifecycleState === "active" && !conv.archived;

/**
 * The chat behind `Chat`: only the one with the exact home key. An older chat without a key never counts, because no
 * field of the server tells it from a retry, a run or a `New chat`. It stays in the list of conversations.
 * When two share the key, the oldest counts, as on the server.
 */
export function resolveHomeConversation(
	botId: string,
	conversations: readonly BotConversationSummary[],
): BotConversationSummary | undefined {
	return conversations
		.filter((conv) => conv.botId === botId && conv.logicalKey === homeLogicalKey(botId) && isOpenChat(conv))
		.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : 1))[0];
}

const oneLine = (text: string | null | undefined): string => text?.replace(/\s+/g, " ").trim() ?? "";

/** Webhook runs of today's server are named after the receipt, which says nothing to the owner. */
const WEBHOOK_RECEIPT_NAME = /^Webhook whr_\S+$/;

export function conversationTitle(conv: BotConversationSummary): string {
	const name = oneLine(conv.name);
	const key = conv.logicalKey ?? "";
	if (WEBHOOK_RECEIPT_NAME.test(name) || (key.startsWith("hook:") && name === `Webhook ${key.slice("hook:".length)}`)) return "Webhook";
	if (name) return name;
	switch (conversationGroup(conv)) {
		case "automations":
			return key.startsWith("hook:") ? "Webhook" : "Scheduled run";
		case "rooms": {
			const end = key.lastIndexOf(":");
			return `#${key.slice("room:".length, end > "room:".length ? end : undefined)}`;
		}
		case "documents":
			return "Document";
		case "direct":
			return "Untitled chat";
	}
}

// ---------------------------------------------------------------------------
// Runs by hand
// ---------------------------------------------------------------------------

/**
 * A run by hand is a chat of the owner. A `look_around` is read-only on the server and would lose that in a chat, so only
 * the kinds named here run, and a kind that is not known does not.
 */
export function canRunByHand(auto: CloudBotAutomation): boolean {
	return !auto.revoked && (auto.triggerKind === "cron" || auto.triggerKind === "interval" || auto.triggerKind === "once");
}

/** The schedule whose run failed. A webhook is none: its delivery cannot be run again. */
export function scheduledFailureAutomationId(need: BotNeedItem): string | undefined {
	if (need.kind !== "bot_failure") return undefined;
	const { automationId, sourceKind, webhookId } = need.metadata;
	if (sourceKind === "webhook" || webhookId) return undefined;
	return typeof automationId === "string" && automationId ? automationId : undefined;
}

/** The automation that `Run again` may start for this report. None while the automation is not known. */
export function runnableFailureAutomation(need: BotNeedItem, automations: readonly CloudBotAutomation[]): CloudBotAutomation | undefined {
	const automationId = scheduledFailureAutomationId(need);
	if (!automationId || need.metadata.triggerKind === "look_around" || need.metadata.sourceKind === "look_around") return undefined;
	return automations.find((auto) => auto.id === automationId && canRunByHand(auto));
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** `Approve cloud_mcp_call` names the tool, not what it would do. */
function isToolNameTitle(title: string, toolName: string | undefined): boolean {
	return toolName ? title === `Approve ${toolName}` : /^Approve [a-z0-9]+(?:_[a-z0-9]+)+$/.test(title);
}

export function needTitle(need: BotNeedItem, automations: readonly CloudBotAutomation[] = []): string {
	if (need.item && (need.kind === "bot_question" || need.kind === "agent_question")) {
		const itemTitle = oneLine(need.item.title);
		return itemTitle ? `#${need.item.no} ${itemTitle}` : `Item #${need.item.no}`;
	}
	const title = oneLine(need.title);
	const target = oneLine(need.targetSummary);
	const automationId = scheduledFailureAutomationId(need);
	const automation = automationId ? automations.find((auto) => auto.id === automationId) : undefined;
	if (automation) return `${automation.name} failed`;
	if (need.kind === "host_approval" && target && (!title || isToolNameTitle(title, need.toolName))) return target;
	if (title) return title;
	if (target) return target;
	const label = needKindLabel(need.kind);
	return label.charAt(0).toUpperCase() + label.slice(1);
}

const DAY_MS = 24 * 60 * 60_000;

/** When an automation runs next. Empty when the server names no time. */
export function automationTimeLabel(auto: CloudBotAutomation, now = Date.now()): string {
	if (!auto.enabled || auto.revoked) return "Paused";
	if (typeof auto.nextRunAt !== "number") return "";
	const wait = auto.nextRunAt - now;
	if (wait <= 0) return "Due";
	const next = new Date(auto.nextRunAt);
	if (wait < DAY_MS) {
		const minutes = next.getMinutes();
		const clock = `${next.getHours() % 12 || 12}${minutes ? `:${String(minutes).padStart(2, "0")}` : ""}`;
		return `${clock} ${next.getHours() < 12 ? "AM" : "PM"}`;
	}
	if (wait < 6 * DAY_MS) return next.toLocaleDateString("en-US", { weekday: "short" });
	return next.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function webhookTimeLabel(hook: CloudBotWebhook): string {
	if (!hook.enabled) return "Paused";
	const events = hook.eventFilter?.events ?? [];
	return events.length === 1 && events[0] ? `On ${events[0].replaceAll("_", " ")}` : "Webhook";
}

export type BotSettingsTarget =
	| { panel: "identity"; section?: "projects" }
	| { panel: "automations"; automationId?: string; webhookId?: string; create?: boolean };
