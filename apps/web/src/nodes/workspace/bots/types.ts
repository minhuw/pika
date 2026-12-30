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
import type { NodeView } from "../../client";
import {
	type BotNeedFailure,
	type BotNeedRecord,
	type BotPermissionMode,
	type BotRecord,
	type BotRunRecord,
	type BotRunStatus,
	type BotTriggerKind,
	utf8Length,
} from "../../contract";
import { shortAgo } from "../inbox";

export type BotWorkspaceTab = "chat" | "overview" | "automations" | "identity";

export const BOT_WORKSPACE_TABS: readonly { id: BotWorkspaceTab; label: string }[] = [
	{ id: "chat", label: "Chat" },
	{ id: "overview", label: "Overview" },
	{ id: "automations", label: "Automations" },
	{ id: "identity", label: "Identity" },
] as const;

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

export interface BotPermissionMeta {
	mode: BotPermissionMode;
	label: string;
	shortLabel: string;
	description: string;
}

export const BOT_PERMISSION_OPTIONS: readonly BotPermissionMeta[] = [
	{
		mode: "propose-only",
		label: "Propose only",
		shortLabel: "Propose only",
		description: "Recommended default. Isolated worktrees and proposals only; blocks git push, merge, and direct repo edits.",
	},
	{
		mode: "read-only",
		label: "Read only",
		shortLabel: "Read only",
		description: "Strictly read-only. Hard-blocks file writes, edits, shell commands, and mutating actions.",
	},
	{
		mode: "full-access",
		label: "Full access",
		shortLabel: "Full access",
		description: "Full tool access within granted projects while keeping approval gates on destructive actions.",
	},
] as const;

export const BOT_PERMISSION_LABEL: Readonly<Record<BotPermissionMode, string>> = {
	"read-only": "Read only",
	"propose-only": "Propose only",
	"full-access": "Full access",
};

export const BOT_CONVERSATION_MODE_OPTIONS: readonly { value: BotAutomationConversationMode; label: string; description: string }[] = [
	{ value: "persistent", label: "Persistent thread", description: "Reuses one persistent Cloud conversation across runs." },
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
	bot_memory_proposal: "Memory",
	doc_proposal: "Doc proposal",
	bot_paused: "Paused",
	bot_failure: "Failed",
	node_offline: "Node offline",
};

export function needKindLabel(kind: string): string {
	return BOT_NEED_KIND_LABELS[kind] ?? kind.replaceAll("_", " ");
}

export const BOT_NEED_FAILURE_LABELS: Readonly<Record<BotNeedFailure["kind"], string>> = { failed: "Failed", missed: "Missed" };

export const BOT_RUN_STATUS_LABELS: Readonly<Record<BotRunStatus, string>> = {
	queued: "Queued",
	running: "Running",
	succeeded: "Succeeded",
	failed: "Failed",
	stopped: "Stopped",
};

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

export function runStatusDotClass(status: BotRunStatus): string {
	switch (status) {
		case "running":
		case "queued":
			return "bg-blue-glyph running-dot";
		case "succeeded":
			return "bg-green-glyph";
		case "failed":
			return "bg-red-glyph";
		case "stopped":
			return "bg-subtle";
	}
}

export function runStatusTextClass(status: BotRunStatus): string {
	switch (status) {
		case "running":
		case "queued":
			return "text-blue";
		case "succeeded":
			return "text-green";
		case "failed":
			return "text-red";
		case "stopped":
			return "text-subtle";
	}
}

export function deliveryStatusBadgeClass(status: string): string {
	switch (status) {
		case "pending":
		case "buffered":
			return "bg-yellow-soft text-yellow";
		case "dispatched":
			return "bg-blue-soft text-blue";
		case "settled":
		case "acked":
			return "bg-green-soft text-green";
		case "rejected":
			return "bg-red-soft text-red";
		case "filtered":
			return "bg-[var(--ws-subtle,var(--color-soft))] text-muted";
		default:
			return "bg-[var(--ws-subtle,var(--color-soft))] text-subtle";
	}
}

export function needKindBadgeClass(kind: string): string {
	switch (kind) {
		case "approval":
		case "host_approval":
		case "question":
		case "bot_paused":
		case "node_offline":
			return "bg-yellow-soft text-yellow";
		case "proposal":
		case "bot_question":
			return "bg-blue-soft text-blue";
		case "bot_failure":
			return "bg-red-soft text-red";
		case "bot_memory_proposal":
		case "doc_proposal":
		case "suggestion":
		default:
			return "bg-[var(--ws-subtle,var(--color-soft))] text-muted";
	}
}

/** Red failed; amber waits for the owner. */
export const needFailureBadgeClass = (kind: BotNeedFailure["kind"]): string =>
	kind === "failed" ? "bg-red-soft text-red" : "bg-yellow-soft text-yellow";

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

export function formatRunDuration(startedAt: number, finishedAt?: number | null): string | undefined {
	if (typeof finishedAt !== "number" || !Number.isFinite(startedAt) || !Number.isFinite(finishedAt) || finishedAt < startedAt) {
		return undefined;
	}
	const sec = Math.max(0, Math.round((finishedAt - startedAt) / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const rem = sec % 60;
	return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

export function resolveNodeName(nodes: readonly NodeView[], nodeId: string | null | undefined): string {
	if (!nodeId) return "Cloud";
	return nodes.find((n) => n.info.id === nodeId)?.info.name ?? nodeId;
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

export function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	return `${(bytes / 1024).toFixed(1)} KiB`;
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
