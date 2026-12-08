/**
 * completion-outbox.ts — Batches background completion notifications for turn-boundary / idle delivery.
 */

import type { NotificationDetails } from "./types.js";

export const NOTIFICATION_HOLD_MS = 200;

export interface OutboxMessage {
	content: string;
	details: NotificationDetails;
}

export interface OutboxItem {
	ids: string[];
	executionIds?: (string | undefined)[];
	build(ids: readonly string[], executionIds: readonly (string | undefined)[]): OutboxMessage;
}

export class CompletionOutbox {
	private items: OutboxItem[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private send: (message: OutboxMessage) => void,
		private parentRunning: () => boolean,
	) {}

	add(item: OutboxItem): void {
		item.ids.forEach((id, index) => {
			const executionId = item.executionIds?.[index];
			this.removeWhere(
				(otherId, otherExecutionId) =>
					otherId === id && (executionId === undefined || otherExecutionId === undefined || executionId === otherExecutionId),
			);
		});
		this.items.push(item);
		if (!this.parentRunning()) this.arm();
	}

	onTurnEnd(stopReason: string | undefined): void {
		if (stopReason !== "aborted" && stopReason !== "error") this.flush();
	}

	cancel(id: string, executionId?: string): void {
		this.removeWhere(
			(otherId, otherExecutionId) =>
				otherId === id && (executionId === undefined || otherExecutionId === undefined || executionId === otherExecutionId),
		);
	}

	private removeWhere(matches: (id: string, executionId: string | undefined) => boolean): void {
		for (const item of this.items) {
			const keep = item.ids.map((id, i) => !matches(id, item.executionIds?.[i]));
			item.ids = item.ids.filter((_, i) => keep[i]);
			if (item.executionIds) item.executionIds = item.executionIds.filter((_, i) => keep[i]);
		}
		this.items = this.items.filter((item) => item.ids.length > 0);
	}

	onAgentEnd(): void {
		if (this.items.length > 0) this.arm();
	}

	dispose(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.items = [];
	}

	private arm(): void {
		this.timer ??= setTimeout(() => {
			this.timer = undefined;
			this.flush();
		}, NOTIFICATION_HOLD_MS);
	}

	private flush(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		const items = this.items;
		this.items = [];
		const messages = items.map((item) => item.build(item.ids, item.executionIds ?? item.ids.map(() => undefined)));
		if (messages.length === 0) return;
		try {
			this.send(combine(messages));
		} catch {
			/* stale context */
		}
	}
}

function combine(messages: OutboxMessage[]): OutboxMessage {
	if (messages.length === 1) return messages[0];
	const [first, ...rest] = messages.flatMap(({ details: { others, ...own } }) => [own, ...(others ?? [])]);
	return {
		content: `${messages.length} background tasks finished.\n\n${messages.map((m) => m.content).join("\n\n")}`,
		details: { ...first, others: rest },
	};
}
