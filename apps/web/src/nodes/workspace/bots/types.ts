import type { BotPauseDrainStatus } from "../../../lib/types";
import type {
	BotAutomation,
	BotNeedFailure,
	BotNeedKind,
	BotNeedRecord,
	BotPermissionMode,
	BotRecord,
	BotRunRecord,
	BotRunStatus,
	BotTriggerKind,
	BotWebhookDeliveryRecord,
	BotWebhookDeliveryStatus,
	BotWebhookRecord,
} from "../../contract";
import type { NodeView } from "../../client";
import { shortAgo } from "../inbox";

export type BotWorkspaceTab = "chat" | "overview" | "automations" | "identity";

export const BOT_WORKSPACE_TABS: readonly { id: BotWorkspaceTab; label: string }[] = [
	{ id: "chat", label: "Chat" },
	{ id: "overview", label: "Overview" },
	{ id: "automations", label: "Automations" },
	{ id: "identity", label: "Identity" },
] as const;

export interface BotDetailData {
	bot: BotRecord;
	automations: readonly BotAutomation[];
	webhooks: readonly BotWebhookRecord[];
	runs: readonly BotRunRecord[];
	needs: readonly BotNeedRecord[];
	pauseStatus?: BotPauseDrainStatus | null;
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
		description: "Full local tool access on the assigned host machine, while keeping secret screening on memory writes.",
	},
] as const;

export const BOT_PERMISSION_LABEL: Readonly<Record<BotPermissionMode, string>> = {
	"read-only": "Read only",
	"propose-only": "Propose only",
	"full-access": "Full access",
};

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

export const BOT_NEED_KIND_LABELS: Readonly<Record<BotNeedKind, string>> = {
	approval: "Approval",
	proposal: "Proposal",
	suggestion: "Suggestion",
	question: "Question",
};

export const BOT_NEED_FAILURE_LABELS: Readonly<Record<BotNeedFailure["kind"], string>> = { failed: "Failed", missed: "Missed" };

export const BOT_RUN_STATUS_LABELS: Readonly<Record<BotRunStatus, string>> = {
	queued: "Queued",
	running: "Running",
	succeeded: "Succeeded",
	failed: "Failed",
	stopped: "Stopped",
};

export const BOT_DELIVERY_STATUS_LABELS: Readonly<Record<BotWebhookDeliveryStatus, string>> = {
	buffered: "Buffered",
	dispatched: "Dispatched",
	acked: "Acked",
	rejected: "Rejected",
	expired: "Expired",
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

export function deliveryStatusBadgeClass(status: BotWebhookDeliveryStatus): string {
	switch (status) {
		case "buffered":
			return "bg-yellow-soft text-yellow";
		case "dispatched":
			return "bg-blue-soft text-blue";
		case "acked":
			return "bg-green-soft text-green";
		case "rejected":
			return "bg-red-soft text-red";
		case "expired":
			return "bg-[var(--ws-subtle,var(--color-soft))] text-subtle";
	}
}

export function needKindBadgeClass(kind: BotNeedKind): string {
	switch (kind) {
		case "approval":
			return "bg-yellow-soft text-yellow";
		case "proposal":
			return "bg-blue-soft text-blue";
		case "suggestion":
			return "bg-[var(--ws-subtle,var(--color-soft))] text-muted";
		case "question":
			return "bg-yellow-soft text-yellow";
	}
}

/** Red failed; amber waits for the owner. */
export const needFailureBadgeClass = (kind: BotNeedFailure["kind"]): string => (kind === "failed" ? "bg-red-soft text-red" : "bg-yellow-soft text-yellow");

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
	if (!nodeId) return "Unassigned";
	return nodes.find((n) => n.info.id === nodeId)?.info.name ?? nodeId;
}

export function isSafeHttpUrl(value: unknown): value is string {
	return typeof value === "string" && /^https?:\/\/[^\s]+$/i.test(value.trim());
}

export function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export type WebhookDeliveriesMap = ReadonlyMap<string, readonly BotWebhookDeliveryRecord[]>;
