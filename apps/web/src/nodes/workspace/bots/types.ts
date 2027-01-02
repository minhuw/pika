import type { StatusTone } from "../../../components/ui/status";
import type {
	BotConversationSummary,
	CloudBotAutomation,
	CloudBotRecord,
	CloudBotWebhook,
	CloudBotWebhookDelivery,
} from "../../../lib/api";
import {
	BOT_SOUL_MD_MAX_BYTES,
	type BotAutomationConversationMode,
	type BotAutomationOverlapPolicy,
	type BotBudgetPeriod,
	type BotPauseDrainStatus,
	type BotPreset,
	type BotSlugEntry,
	type LogicalProject,
	RESERVED_BOT_SLUGS,
} from "../../../lib/types";
import {
	type BotNeedRecord,
	type BotPermissionMode,
	type BotRecord,
	type BotRunRecord,
	type BotTriggerKind,
	utf8Length,
} from "../../contract";
import { shortAgo } from "../inbox";

/** Normalized Bot record combining Cloud Bot v2 fields with legacy fixture defaults. */
export type BotViewRecord = CloudBotRecord & Pick<BotRecord, "hostGeneration" | "permissionMode" | "revision">;

export interface BotDetailData<TBot extends CloudBotRecord = BotViewRecord> {
	bot: TBot;
	projectIds?: readonly string[];
	slugs?: readonly BotSlugEntry[];
	automations: readonly CloudBotAutomation[];
	webhooks: readonly CloudBotWebhook[];
	conversations?: readonly BotConversationSummary[];
	runs: readonly BotRunRecord[];
	needs: readonly BotNeedRecord[];
	pauseStatus?: BotPauseDrainStatus | null;
}

export interface BotPresetMeta {
	preset: BotPreset;
	label: string;
	shortLabel: string;
	description: string;
}

export const BOT_PRESET_OPTIONS: readonly BotPresetMeta[] = [
	{
		preset: "proposer",
		label: "Proposer",
		shortLabel: "Proposer",
		description:
			"Recommended default. Can create document proposals and isolated worktrees; asks before direct edits, user memory writes, or MCP calls.",
	},
	{
		preset: "reader",
		label: "Reader",
		shortLabel: "Reader",
		description:
			"Strictly read-only ceiling. Can read documents, comment, post in rooms, recall memory, and run read-only agents. Blocks edits, worktrees, and MCP calls.",
	},
	{
		preset: "operator",
		label: "Operator",
		shortLabel: "Operator",
		description:
			"Full project operator. Can edit documents, run full-access coding agents, write shared memory, and call MCP tools; still asks before deleting documents, worktrees, or memories.",
	},
] as const;

export const BOT_PRESET_LABEL: Readonly<Record<BotPreset, string>> = {
	reader: "Reader",
	proposer: "Proposer",
	operator: "Operator",
};

/** Resolves the effective Cloud Bot v2 IAM preset, tolerating legacy `permissionMode` fixtures. */
export function resolveBotPreset(bot: Pick<CloudBotRecord, "preset" | "permissionMode">): BotPreset {
	if (bot.preset === "reader" || bot.preset === "proposer" || bot.preset === "operator") {
		return bot.preset;
	}
	if (bot.permissionMode === "read-only") return "reader";
	if (bot.permissionMode === "full-access") return "operator";
	return "proposer";
}

export function presetToLegacyPermissionMode(preset: BotPreset): BotPermissionMode {
	switch (preset) {
		case "reader":
			return "read-only";
		case "operator":
			return "full-access";
		default:
			return "propose-only";
	}
}

export function isBotPaused(bot: Pick<CloudBotRecord, "paused" | "enabled">): boolean {
	return Boolean(bot.paused || !bot.enabled);
}

/** Normalizes any Cloud Bot v2 or legacy fixture record into a `BotViewRecord`. */
export function normalizeBotRecord(raw: CloudBotRecord): BotViewRecord {
	const preset = resolveBotPreset(raw);
	return {
		...raw,
		preset,
		paused: raw.paused ?? false,
		botEpoch: typeof raw.botEpoch === "number" ? raw.botEpoch : 1,
		projectIds: Array.isArray(raw.projectIds) ? raw.projectIds : [],
		permissionMode: raw.permissionMode ?? presetToLegacyPermissionMode(preset),
		hostGeneration: typeof raw.hostGeneration === "number" ? raw.hostGeneration : 1,
		revision: typeof raw.revision === "number" ? raw.revision : typeof raw.botEpoch === "number" ? raw.botEpoch : 1,
	};
}

export const BOT_CONVERSATION_MODE_OPTIONS: readonly { value: BotAutomationConversationMode; label: string; description: string }[] = [
	{ value: "persistent", label: "Persistent conversation", description: "Reuses one persistent Cloud conversation across runs." },
	{ value: "fresh", label: "Fresh conversation", description: "Starts a brand-new Cloud conversation on every trigger." },
] as const;

export const BOT_CONVERSATION_MODE_LABELS: Readonly<Record<BotAutomationConversationMode, string>> = {
	persistent: "Persistent",
	fresh: "Fresh",
};

export const BOT_OVERLAP_POLICY_OPTIONS: readonly { value: BotAutomationOverlapPolicy; label: string; description: string }[] = [
	{ value: "skip", label: "Skip if busy", description: "Skips a scheduled slot if the previous run is still active." },
	{ value: "queue_one", label: "Queue one", description: "Queues at most one follow-up turn if the bot is already running." },
] as const;

export const BOT_OVERLAP_POLICY_LABELS: Readonly<Record<BotAutomationOverlapPolicy, string>> = {
	skip: "Skip overlap",
	queue_one: "Queue one",
};

export const BOT_BUDGET_PERIOD_OPTIONS: readonly { value: BotBudgetPeriod; label: string }[] = [
	{ value: "monthly", label: "Monthly (UTC)" },
	{ value: "daily", label: "Daily (UTC)" },
] as const;

export const BOT_TRIGGER_LABELS: Readonly<Record<BotTriggerKind, string>> = {
	chat: "Chat",
	cron: "Cron",
	interval: "Interval",
	once: "Once",
	webhook: "Webhook",
	chatroom: "Chatroom",
	look_around: "Look around",
	memory_upkeep: "Memory upkeep",
};

export const BOT_NEED_KIND_LABELS: Readonly<Record<string, string>> = {
	approval: "Approval",
	proposal: "Proposal",
	suggestion: "Suggestion",
	question: "Question",
	host_approval: "Approval",
	bot_question: "Question",
	agent_question: "Question from agent",
	bot_memory_proposal: "Memory",
	doc_proposal: "Doc proposal",
	bot_paused: "Paused",
	bot_failure: "Failed",
	node_offline: "Node offline",
};

export function needKindLabel(kind: string): string {
	return BOT_NEED_KIND_LABELS[kind] ?? kind.replaceAll("_", " ");
}

export const BOT_DELIVERY_STATUS_LABELS: Readonly<Record<string, string>> = {
	pending: "Pending",
	dispatched: "Dispatched",
	settled: "Settled",
	expired: "Expired",
	filtered: "Filtered",
	buffered: "Buffered",
	acked: "Acked",
	rejected: "Rejected",
};

export function deliveryStatusTone(status: string): StatusTone {
	switch (status) {
		case "pending":
		case "buffered":
			return "yellow";
		case "dispatched":
			return "blue";
		case "settled":
		case "acked":
			return "green";
		case "rejected":
			return "red";
		default:
			return "neutral";
	}
}

export const BOT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Case-insensitive check against reserved `@all` / `@everyone` room broadcast handles. */
export function isReservedBotSlug(raw: string): boolean {
	const lowered = raw.trim().toLowerCase();
	return (RESERVED_BOT_SLUGS as readonly string[]).includes(lowered);
}

/** Validates a Cloud Bot v2 slug syntax & reserved handles (`"all"`, `"everyone"`). */
export function validateBotSlug(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return "Enter a slug for this bot.";
	if (isReservedBotSlug(trimmed)) {
		return `Slug "${trimmed.toLowerCase()}" is reserved ("all" and "everyone" cannot be used).`;
	}
	if (!BOT_SLUG_RE.test(trimmed)) {
		return "Slug must be 1–64 lowercase letters, digits, '-', or '_', starting with a letter or digit.";
	}
	return null;
}

/** Validates `SOUL.md` against the hard 8,192 UTF-8 byte cap (`RFC-014` §4.1). */
export function validateSoulMd(text: string): string | null {
	const bytes = utf8Length(text);
	if (bytes > BOT_SOUL_MD_MAX_BYTES) {
		return `SOUL.md is ${bytes.toLocaleString("en")} bytes, exceeding the ${BOT_SOUL_MD_MAX_BYTES.toLocaleString("en")} byte limit.`;
	}
	return null;
}

/** Derives a valid `BOT_SLUG` (`^[a-z0-9][a-z0-9_-]{0,63}$`) from a human bot name. */
export function deriveBotSlug(name: string): string {
	const cleaned = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^[-_]+|[-_]+$/g, "")
		.slice(0, 64);
	return cleaned;
}

export function formatTimeAgo(ms: number | null | undefined, now = Date.now()): string {
	if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
	return shortAgo(ms, now);
}

export function resolveProjectName(projects: readonly LogicalProject[] | undefined, projectId: string | null | undefined): string {
	if (!projectId) return "";
	const match = projects?.find((p) => p.id === projectId);
	if (!match) return projectId;
	return match.name?.trim() || match.key;
}

export function isSafeHttpUrl(value: unknown): value is string {
	return typeof value === "string" && /^https?:\/\/[^\s]+$/i.test(value.trim());
}

export function formatSoulByteMeter(bytes: number, maxBytes = BOT_SOUL_MD_MAX_BYTES): string {
	return `${bytes.toLocaleString("en")} / ${maxBytes.toLocaleString("en")} B`;
}

export function formatUsdMicrosInput(micros: number | null | undefined): string {
	if (typeof micros !== "number" || !Number.isFinite(micros) || micros < 0) return "";
	const usd = micros / 1_000_000;
	return Number.isInteger(usd) ? String(usd) : usd.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

export function parseUsdToMicros(raw: string): number | null | "invalid" {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (!/^\d+(?:\.\d{1,6})?$/.test(trimmed)) return "invalid";
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed < 0) return "invalid";
	return Math.round(parsed * 1_000_000);
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export type WebhookDeliveriesMap = ReadonlyMap<string, readonly CloudBotWebhookDelivery[]>;
