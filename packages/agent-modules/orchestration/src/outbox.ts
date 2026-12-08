/**
 * outbox.ts — Batches background worker completion notifications for turn-boundary / idle delivery.
 * Preserves `{ id, executionId, others?: [...] }` wire compatibility with `goal` and `selfdrive`.
 */
import type { WorkerNotificationDetails } from "./types.ts";

export const NOTIFICATION_HOLD_MS = 200;

export interface OutboxMessage<TDetails extends { id: string; executionId?: string; others?: unknown[] } = WorkerNotificationDetails> {
	content: string;
	details: TDetails;
}

export interface OutboxItem<TDetails extends { id: string; executionId?: string; others?: unknown[] } = WorkerNotificationDetails> {
	ids: string[];
	executionIds?: (string | undefined)[];
	build(ids: readonly string[], executionIds: readonly (string | undefined)[]): OutboxMessage<TDetails>;
}

export class CompletionOutbox<TDetails extends { id: string; executionId?: string; others?: unknown[] } = WorkerNotificationDetails> {
	private readonly send: (message: OutboxMessage<TDetails>) => void;
	private readonly parentRunning: () => boolean;
	private items: OutboxItem<TDetails>[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(send: (message: OutboxMessage<TDetails>) => void, parentRunning: () => boolean) {
		this.send = send;
		this.parentRunning = parentRunning;
	}

	add(item: OutboxItem<TDetails>): void {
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

	onAgentEnd(): void {
		if (this.items.length > 0) this.arm();
	}

	dispose(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.items = [];
	}

	private removeWhere(matches: (id: string, executionId: string | undefined) => boolean): void {
		for (const item of this.items) {
			const keep = item.ids.map((id, i) => !matches(id, item.executionIds?.[i]));
			item.ids = item.ids.filter((_, i) => keep[i]);
			if (item.executionIds) item.executionIds = item.executionIds.filter((_, i) => keep[i]);
		}
		this.items = this.items.filter((item) => item.ids.length > 0);
	}

	private arm(): void {
		if (this.timer !== undefined) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.flush();
		}, NOTIFICATION_HOLD_MS);
		this.timer.unref?.();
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
			// Ignore stale/disposed session handles.
		}
	}
}

function combine<TDetails extends { id: string; executionId?: string; others?: unknown[] }>(
	messages: OutboxMessage<TDetails>[],
): OutboxMessage<TDetails> {
	if (messages.length === 1) return messages[0]!;
	const expanded = messages.flatMap(({ details }) => {
		const { others, ...own } = details;
		return [own, ...(Array.isArray(others) ? others : [])];
	});
	const [first, ...rest] = expanded;
	return {
		content: `${messages.length} background tasks finished.\n\n${messages.map((m) => m.content).join("\n\n")}`,
		details: { ...(first as Record<string, unknown>), others: rest } as TDetails,
	};
}
