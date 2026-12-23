import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { duration, exitDescription, quoteTail } from "./format.ts";
import { sharedState, type SharedState } from "./state.ts";
import type { ProcessEvent, ProcessInfo } from "./types.ts";

export const MESSAGE_TYPE = "process-event";
export const COALESCE_MS = 250;
/**
 * Emitted on the session's own `pi.events` with the message's details when no event of a batch starts or steers a turn:
 * Pi shows such a message to session listeners only, never to extensions.
 */
export const QUIET_EVENTS = "processes:quiet-events";

export interface EventSummary {
	type: ProcessEvent["type"];
	process: string;
	id: string;
	/** ProcessInfo.startedAt of the run this event belongs to; a restart keeps the id. */
	startedAt: number;
	text: string;
}
export interface ProcessEventDetails { events: EventSummary[] }
export interface Notifier { handle(event: ProcessEvent): void; dispose(): void }

export const readyKey = (process: ProcessInfo) => `${process.id}:${process.readyAt}`;
const label = (process: ProcessInfo) => `[process ${process.name}]`;
const urlsSuffix = (process: ProcessInfo) => (process.urls.length > 0 ? ` ${process.urls.join(" ")}` : "");

function ended(process: ProcessInfo): string {
	const after = process.endedAt !== undefined ? ` after ${duration(process.endedAt - process.startedAt)}` : "";
	const how = exitDescription(process);
	return `exited${how ? ` with ${how}` : ""}${after}`;
}

function withTail(head: string, lines: string[]): string {
	const quoted = quoteTail(lines);
	return quoted ? `${head}; last lines:\n${quoted}` : head;
}

export function describeEvent(event: ProcessEvent, now = Date.now()): string | undefined {
	const p = event.process;
	switch (event.type) {
		case "ready":
			return `${label(p)} ready (${event.via})${urlsSuffix(p)} after ${duration((p.readyAt ?? now) - p.startedAt)}`;
		case "ready_timeout":
			return withTail(`${label(p)} not ready after ${duration(now - p.startedAt)}; still ${p.status}`, event.tail);
		case "error_output":
			return `${label(p)} error output${event.suppressed > 0 ? ` (${event.suppressed} more suppressed)` : ""}:\n${quoteTail(event.lines)}`;
		case "exit":
			return withTail(`${label(p)} ${ended(p)}`, event.tail);
		case "wait_done": {
			const head = `${label(p)} wait ${event.waitId} (${event.until})`;
			if (event.outcome === "timeout") return withTail(`${head} timed out; still ${p.status}`, event.tail);
			if (event.outcome === "exited") return withTail(`${head} unmet: ${ended(p)}`, event.tail);
			if (event.until === "match") return `${head} matched: ${event.line ?? ""}`;
			return event.until === "exit" ? withTail(`${head} done: ${ended(p)}`, event.tail) : `${head} done: ready${urlsSuffix(p)}`;
		}
		case "changed":
			return undefined;
	}
}

export function createNotifier(
	pi: Pick<ExtensionAPI, "sendMessage" | "events">,
	ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	sessionId: string,
	state: SharedState = sharedState(),
): Notifier {
	let pending: { summary: EventSummary; trigger: boolean; readyKey?: string }[] = [];
	let timer: ReturnType<typeof setTimeout> | undefined;

	const flush = () => {
		timer = undefined;
		const { reportedReady } = state;
		const batch = pending.filter((item) => !(item.readyKey && reportedReady.delete(item.readyKey)));
		pending = [];
		if (batch.length === 0) return;
		const details: ProcessEventDetails = { events: batch.map((i) => i.summary) };
		const triggerTurn = batch.some((i) => i.trigger);
		pi.sendMessage<ProcessEventDetails>(
			{ customType: MESSAGE_TYPE, content: batch.map((i) => i.summary.text).join("\n\n"), display: true, details },
			{ deliverAs: "steer", triggerTurn },
		);
		// After the message, so that a turn a listener starts already has it in context.
		if (!triggerTurn) pi.events.emit(QUIET_EVENTS, details);
	};
	const queue = (event: ProcessEvent, text: string, trigger: boolean) => {
		pending.push({ summary: { type: event.type, process: event.process.name, id: event.process.id, startedAt: event.process.startedAt, text }, trigger, ...(event.type === "ready" ? { readyKey: readyKey(event.process) } : {}) });
		timer ??= setTimeout(flush, COALESCE_MS);
	};

	return {
		handle(event) {
			if (event.type === "changed" || event.process.attached) return;
			const { userStops, waits } = state;
			if (event.type === "wait_done") {
				if (waits.get(event.waitId) !== sessionId) return;
				waits.delete(event.waitId);
				return queue(event, describeEvent(event)!, true);
			}
			const text = describeEvent(event)!;
			if (event.process.owner !== sessionId) {
				if (event.type !== "error_output" && !(event.type === "exit" && event.requested) && ctx.hasUI) ctx.ui.notify(text, event.type === "ready" ? "info" : "warning");
				return;
			}
			if (event.type === "exit" && event.requested) {
				if ((userStops.get(event.process.id) ?? 0) > 0) {
					queue(event, `${label(event.process)} stopped by the user${event.process.signal ? ` (${exitDescription(event.process)})` : ""}`, false);
				}
				return;
			}
			queue(event, text, true);
		},
		dispose() {
			clearTimeout(timer);
			timer = undefined;
			pending = [];
		},
	};
}
