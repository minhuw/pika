/**
 * Pure helpers for Bot items: status labels/icons, link parsing, and matching linked Agents to items.
 */
import { Circle, CircleCheck, CircleDot, CircleX, Clock, type LucideIcon } from "lucide-react";
import type { BotItemStatus, BotItemSummary } from "../../../lib/api";
import type { ControlledAgent } from "./botActivity";

export const BOT_ITEM_STATUSES: readonly BotItemStatus[] = ["planned", "in_progress", "waiting", "done", "cancelled"];

export const BOT_ITEM_STATUS_LABELS: Readonly<Record<BotItemStatus, string>> = {
	planned: "Planned",
	in_progress: "In progress",
	waiting: "Waiting",
	done: "Done",
	cancelled: "Cancelled",
};

export interface BotItemStatusMeta {
	label: string;
	icon: LucideIcon;
	tone: string;
}

export const BOT_ITEM_STATUS_META: Readonly<Record<BotItemStatus, BotItemStatusMeta>> = {
	planned: { label: "Planned", icon: Circle, tone: "text-subtle" },
	in_progress: { label: "In progress", icon: CircleDot, tone: "text-blue-glyph" },
	waiting: { label: "Waiting", icon: Clock, tone: "text-subtle" },
	done: { label: "Done", icon: CircleCheck, tone: "text-green-glyph" },
	cancelled: { label: "Cancelled", icon: CircleX, tone: "text-subtle" },
};

/** Statuses that ask for an optional note in the drawer before saving. */
export function statusPromptsForNote(status: BotItemStatus): boolean {
	return status === "waiting" || status === "done" || status === "cancelled";
}

export function isClosedBotItemStatus(status: BotItemStatus): boolean {
	return status === "done" || status === "cancelled";
}

export type ParsedBotItemLink =
	| { kind: "agent"; raw: string; nodeId: string; agentId: string }
	| { kind: "doc"; raw: string; docId: string }
	| { kind: "url"; raw: string; href: string; label: string }
	| { kind: "unknown"; raw: string };

export function parseBotItemLink(raw: string): ParsedBotItemLink {
	const value = raw.trim();
	if (!value || /\s/.test(value)) return { kind: "unknown", raw };
	if (value.startsWith("agent:")) {
		const rest = value.slice("agent:".length);
		const slash = rest.indexOf("/");
		if (slash > 0 && slash < rest.length - 1) {
			const nodeId = rest.slice(0, slash);
			const agentId = rest.slice(slash + 1);
			if (!agentId.includes("/")) return { kind: "agent", raw: value, nodeId, agentId };
		}
		return { kind: "unknown", raw: value };
	}
	if (value.startsWith("doc:cloud:")) {
		const docId = value.slice("doc:cloud:".length);
		if (docId) return { kind: "doc", raw: value, docId };
		return { kind: "unknown", raw: value };
	}
	if (value.startsWith("https://")) {
		try {
			const parsed = new URL(value);
			if (parsed.protocol === "https:") {
				const path = parsed.pathname === "/" ? "" : parsed.pathname;
				return { kind: "url", raw: value, href: parsed.href, label: `${parsed.host}${path}` };
			}
		} catch {
			// Invalid URL falls through to unknown.
		}
	}
	return { kind: "unknown", raw: value };
}

/** Matches an item's `agent:<nodeId>/<agentId>` links against active Agents (`activity.agents`). */
export function linkedAgentsForItem(
	item: Pick<BotItemSummary, "links">,
	agentsByKey: ReadonlyMap<string, ControlledAgent>,
): ControlledAgent[] {
	const matched: ControlledAgent[] = [];
	const seen = new Set<string>();
	for (const link of item.links) {
		const parsed = parseBotItemLink(link);
		if (parsed.kind !== "agent") continue;
		const key = `${parsed.nodeId}/${parsed.agentId}`;
		if (seen.has(key)) continue;
		const found = agentsByKey.get(key);
		if (found) {
			seen.add(key);
			matched.push(found);
		}
	}
	return matched;
}

export function indexAgentsByLink(agents: readonly ControlledAgent[]): Map<string, ControlledAgent> {
	const map = new Map<string, ControlledAgent>();
	for (const entry of agents) map.set(`${entry.nodeId}/${entry.agent.agentId}`, entry);
	return map;
}
