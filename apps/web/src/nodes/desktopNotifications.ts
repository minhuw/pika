import { useEffect, useEffectEvent, useRef } from "react";
import type { DesktopNotificationPayload, PikaDesktopBridge } from "../lib/desktop";
import { agentAlertUrl } from "../pages/workspace/store";
import { attentionAlertTitle } from "./bot-alerts";
import type { NodesClient, NodesSnapshot } from "./client";
import { type AttentionUpdated, sanitize } from "./contract";
import { useDesktopNotificationsEnabled } from "./desktopNotificationPreferences";
import type { UseAttentionResult } from "./useAttention";

/** A single line, at most 120 Unicode code points (240 UTF-16 units). */
function preview(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	const chars = Array.from(line);
	return chars.length <= 120 ? line : `${chars.slice(0, 119).join("")}…`;
}

/** Only compare lists from the same live channel. The first list after a reconnect is a new baseline. */
export function agentCompletionNotifications(before: NodesSnapshot, after: NodesSnapshot): DesktopNotificationPayload[] {
	const notifications: DesktopNotificationPayload[] = [];
	if (before.status !== "open" || after.status !== "open") return notifications;
	for (const node of after.nodes) {
		if (!node.agentsListed || node.link.kind !== "ready") continue;
		const previous = before.nodes.find((view) => view.info.id === node.info.id);
		if (!previous?.agentsListed || previous.link.kind !== "ready" || previous.epoch !== node.epoch || previous.agents === node.agents)
			continue;
		const running = new Map<string, number>();
		for (const agent of previous.agents ?? []) {
			if (agent.runState === "running" && agent.completedTurn !== undefined) running.set(agent.agentId, agent.completedTurn);
		}
		for (const agent of node.agents ?? []) {
			if (agent.archived || agent.runState !== "idle" || agent.completedTurn === undefined) continue;
			const turn = running.get(agent.agentId);
			// The daemon counts both successful and failed turns, but skips owner aborts.
			if (turn === undefined || agent.completedTurn <= turn) continue;
			const name = preview(sanitize(agent.name));
			notifications.push({
				id: `agent:${node.info.id}:${agent.agentId}`,
				title: name && name !== agent.agentId ? name : "Agent",
				body: agent.failedTurn?.turn === agent.completedTurn ? "Run failed" : "Run completed",
				target: agentAlertUrl(node.info.id, agent.agentId),
			});
		}
	}
	return notifications;
}

const attentionId = (itemId: string) => `attention:${itemId}`;

export function useDesktopNotifications(
	bridge: Pick<PikaDesktopBridge, "notify" | "closeNotification" | "setBadgeCount"> | undefined,
	client: Pick<NodesClient, "subscribe" | "getSnapshot" | "attentionSeq" | "onAttentionUpdated"> | null,
	attention: UseAttentionResult,
): void {
	const enabled = useDesktopNotificationsEnabled();
	const { openItems, openCount, attentionSeq, loading, unsupported, error } = attention;
	const badge = enabled && client ? openCount : 0;
	useEffect(() => bridge?.setBadgeCount(badge), [bridge, badge]);
	useEffect(() => () => bridge?.setBadgeCount(0), [bridge]);

	// A live push identifies the arrival. Only the authoritative HTTP row supplies display text.
	const pending = useRef(new Map<string, number>());
	const notified = useRef(new Set<string>());
	const onAttention = useEffectEvent((event: AttentionUpdated) => {
		if (loading || unsupported || error || event.attentionSeq <= attentionSeq) return;
		if (event.state !== "open") {
			pending.current.delete(event.itemId);
		} else if (!openItems.some((item) => item.itemId === event.itemId)) {
			pending.current.set(event.itemId, event.attentionSeq);
		}
	});

	useEffect(() => {
		if (!bridge || !client || !enabled) return;
		const arrivals = pending.current;
		const shown = notified.current;
		let previous = client.getSnapshot();
		let welcomeSeq = client.attentionSeq ?? 0;
		const offAttention = client.onAttentionUpdated((event) => {
			if (previous.status === "open" && event.attentionSeq > welcomeSeq) onAttention(event);
		});
		const unsubscribe = client.subscribe(() => {
			const next = client.getSnapshot();
			if (next.status !== "open") arrivals.clear();
			else if (previous.status !== "open") welcomeSeq = client.attentionSeq ?? 0;
			for (const payload of agentCompletionNotifications(previous, next)) bridge.notify(payload);
			previous = next;
		});
		return () => {
			offAttention();
			unsubscribe();
			arrivals.clear();
			for (const itemId of shown) bridge.closeNotification(attentionId(itemId));
			shown.clear();
		};
	}, [bridge, client, enabled]);

	useEffect(() => {
		if (!bridge || !client || !enabled) return;
		if (loading || unsupported || error) {
			pending.current.clear();
			return;
		}
		if (!pending.current.size && !notified.current.size) return;
		const openIds = new Set(openItems.map((item) => item.itemId));
		for (const itemId of notified.current) {
			if (openIds.has(itemId)) continue;
			bridge.closeNotification(attentionId(itemId));
			notified.current.delete(itemId);
		}
		for (const item of openItems) {
			if (pending.current.get(item.itemId) !== item.attentionSeq) continue;
			pending.current.delete(item.itemId);
			notified.current.add(item.itemId);
			bridge.notify({
				id: attentionId(item.itemId),
				title: "Needs you",
				body: preview(attentionAlertTitle(item)),
				target: `/workspace?attention=${encodeURIComponent(item.itemId)}`,
			});
		}
		for (const [itemId, seq] of pending.current) {
			if (seq <= attentionSeq) pending.current.delete(itemId);
		}
	}, [bridge, client, enabled, loading, unsupported, error, openItems, attentionSeq]);
}
