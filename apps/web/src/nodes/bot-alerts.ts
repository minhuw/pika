import { useEffect, useRef } from "react";
import { useDesktop } from "../lib/desktop";
import { readLocal, writeLocal } from "../lib/storage";
import type { NodesClient, NodesSnapshot, NodeView } from "./client";
import { botNeedFailure, sanitize } from "./contract";

export interface BotAlert {
	needId: string;
	botId: string;
	title: string;
	body: string;
}

const STORE_KEY = "pika-bot-needs-alerted";
const MAX_TOLD = 500;

/** The bot's page, on its overview: "Needs you" and the runs. */
export const botWorkspaceUrl = (botId: string): string => `/workspace?bot=${encodeURIComponent(botId)}`;

function readTold(): string[] {
	try {
		const raw: unknown = JSON.parse(readLocal(STORE_KEY) ?? "[]");
		return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
	} catch {
		return []; // Someone else's text in the storage; the next write replaces it.
	}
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
					const stored = readTold();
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
		if (!bridge && (typeof Notification === "undefined" || Notification.permission !== "granted")) return;
		alerts.current ??= new BotAlerts();
		for (const alert of alerts.current.update(snapshot.nodes)) {
			const id = `bot-need:${alert.needId}`;
			const route = botWorkspaceUrl(alert.botId);
			if (bridge) {
				bridge.notify({ id, title: alert.title, body: alert.body, route });
				continue;
			}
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
