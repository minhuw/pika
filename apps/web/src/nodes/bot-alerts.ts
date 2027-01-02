import { useEffect, useRef } from "react";
import { useDesktop } from "../lib/desktop";
import { readLocal, writeLocal } from "../lib/storage";
import type { NodesClient, NodesSnapshot, NodeView } from "./client";
import { type AttentionItem, type AttentionItemKind, botNeedFailure, sanitize } from "./contract";
import { isOpenAttentionItem } from "./useAttention";

export interface BotAlert {
	needId: string;
	botId: string;
	title: string;
	body: string;
}

export interface AttentionAlert {
	key: string;
	itemId: string;
	attentionSeq: number;
	kind: AttentionItemKind;
	title: string;
	body: string;
	route: string;
}

const STORE_KEY = "pika-bot-needs-alerted";
const ATTENTION_STORE_KEY = "pika-attention-alerted";
const MAX_TOLD = 500;

/** The bot's page, on its overview: "Needs you" and the runs. */
export const botWorkspaceUrl = (botId: string): string => `/workspace?bot=${encodeURIComponent(botId)}`;

/** Target workspace route when the owner clicks a unified `AttentionItem` notification. */
export function attentionWorkspaceUrl(item: Pick<AttentionItem, "docId" | "convId" | "botId" | "nodeId">): string {
	if (item.docId) return `/workspace/documents/${encodeURIComponent(item.docId)}`;
	if (item.convId) return `/workspace/cloud/${encodeURIComponent(item.convId)}`;
	if (item.botId) return botWorkspaceUrl(item.botId);
	if (item.nodeId) return `/workspace/${encodeURIComponent(item.nodeId)}`;
	return "/workspace";
}

/** Deterministic deduplication key for a unified `AttentionItem` notification across browser tabs. */
export const attentionAlertKey = (item: Pick<AttentionItem, "itemId" | "attentionSeq">): string => `${item.itemId}@${item.attentionSeq}`;

const ATTENTION_DEFAULT_TITLES: Record<AttentionItemKind, string> = {
	host_approval: "Approval needed",
	bot_question: "Question from bot",
	bot_need: "Bot needs you",
	bot_memory_proposal: "Memory proposal",
	isolated_quota_full: "Quota reached",
	bot_paused: "Bot paused",
	bot_failure: "Bot failure",
	node_offline: "Machine offline",
	doc_proposal: "Document proposal",
	doc_mention: "Document mention",
	agent_question: "Question from agent",
};

export function attentionAlertTitle(item: AttentionItem): string {
	return sanitize(item.title).trim() || ATTENTION_DEFAULT_TITLES[item.kind] || "Needs you";
}

function readToldFrom(storageKeyName: string): string[] {
	try {
		const raw: unknown = JSON.parse(readLocal(storageKeyName) ?? "[]");
		return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
	} catch {
		return []; // Someone else's text in the storage; the next write replaces it.
	}
}

/**
 * Multi-tab notification deduplicator for unified Cloud `AttentionItem` entries, keyed by
 * `item.itemId` + `attentionSeq` and persisted in `localStorage` so concurrent tabs and reloads
 * never fire duplicate OS/browser notifications for the same `AttentionItem` revision.
 */
export class AttentionAlerts {
	#told = new Set<string>();

	update(items: readonly AttentionItem[]): AttentionAlert[] {
		const alerts: AttentionAlert[] = [];
		for (const item of items) {
			if (!isOpenAttentionItem(item)) continue;
			const key = attentionAlertKey(item);
			if (this.#told.has(key)) continue;
			this.#told.add(key);
			// Read each time: another browser tab may already have notified for this key.
			const stored = readToldFrom(ATTENTION_STORE_KEY);
			if (stored.includes(key)) continue;
			writeLocal(ATTENTION_STORE_KEY, JSON.stringify([...stored, key].slice(-MAX_TOLD)));

			const title = attentionAlertTitle(item);
			const isQuestion = item.kind === "bot_question" || item.kind === "agent_question";
			const agentName = item.kind === "agent_question" ? sanitize(item.agent?.name).trim() : "";
			const toolPart = isQuestion ? "" : sanitize(item.toolName).trim();
			const parts = [agentName, toolPart, sanitize(item.targetSummary).trim(), sanitize(item.body).trim()].filter(
				(part, index, list) => Boolean(part) && part !== title && list.indexOf(part) === index,
			);
			const body = parts.join(". ").trim();
			alerts.push({
				key,
				itemId: item.itemId,
				attentionSeq: item.attentionSeq,
				kind: item.kind,
				title,
				body,
				route: attentionWorkspaceUrl(item),
			});
		}
		return alerts;
	}
}

/** Shows unified `AttentionAlerts`; clicking a notification opens its target route. */
export function useAttentionAlerts(items: readonly AttentionItem[], open: (url: string) => void) {
	const { bridge } = useDesktop();
	const alerts = useRef<AttentionAlerts>(null);
	const openRef = useRef(open);
	openRef.current = open;

	useEffect(() => {
		if (bridge || typeof Notification === "undefined" || Notification.permission !== "granted") return;
		alerts.current ??= new AttentionAlerts();
		for (const alert of alerts.current.update(items)) {
			try {
				const notification = new Notification(alert.title, {
					body: alert.body,
					tag: `pika-attention:${alert.key}`,
				});
				notification.onclick = () => {
					window.focus();
					openRef.current(alert.route);
					notification.close();
				};
			} catch (error) {
				console.warn("pika: a notification could not be shown", error);
			}
		}
	}, [items, bridge]);
}

/**
 * Scheduled tasks of bots that failed or were missed, for notifications: one alert for each entry in "Needs you". This
 * browser remembers the entries it told of, so neither a further count nor a reload tells again, and an entry made while
 * no page was open is told when one opens.
 */
export class BotAlerts {
	#told = new Set<string>();

	update(nodes: readonly NodeView[]): BotAlert[] {
		const alerts: BotAlert[] = [];
		for (const view of nodes) {
			for (const [botId, needs] of view.botNeeds ?? []) {
				for (const need of needs) {
					if (need.status !== "open" || !botNeedFailure(need) || this.#told.has(need.id)) continue;
					this.#told.add(need.id);
					// Read each time: another window may have told of it.
					const stored = readToldFrom(STORE_KEY);
					if (stored.includes(need.id)) continue;
					writeLocal(STORE_KEY, JSON.stringify([...stored, need.id].slice(-MAX_TOLD)));
					const name = view.bots?.find((bot) => bot.id === botId)?.name;
					const says = `${sanitize(need.title)}. ${sanitize(need.body ?? "")}`.trim();
					alerts.push({ needId: need.id, botId, title: name ? sanitize(name) : "Bot", body: says });
				}
			}
		}
		return alerts;
	}
}

/** Shows `BotAlerts`; a click opens the bot. */
export function useBotAlerts(snapshot: NodesSnapshot, _client: NodesClient | null, open: (url: string) => void) {
	const { bridge } = useDesktop();
	const alerts = useRef<BotAlerts>(null);
	const openRef = useRef(open);
	openRef.current = open;

	useEffect(() => {
		// While the browser may not notify, the alerts wait for the permission.
		if (bridge || typeof Notification === "undefined" || Notification.permission !== "granted") return;
		alerts.current ??= new BotAlerts();
		for (const alert of alerts.current.update(snapshot.nodes)) {
			const id = `bot-need:${alert.needId}`;
			const route = botWorkspaceUrl(alert.botId);
			try {
				const notification = new Notification(alert.title, { body: alert.body, tag: `pika-node:${id}` });
				notification.onclick = () => {
					window.focus();
					openRef.current(route);
					notification.close();
				};
			} catch (error) {
				console.warn("pika: a notification could not be shown", error);
			}
		}
	}, [snapshot, bridge]);
}
