import { JOURNAL_SCHEMA_VERSION } from "../config.ts";
import type { JournalEvent, JournalEventType, JournalInput } from "../types.ts";
import { isPlainObject } from "../utils.ts";

const EVENT_TYPES: ReadonlySet<string> = new Set<JournalEventType>([
	"run.started", "goal.approved", "plan.updated", "script.launched", "script.settled",
	"step.started", "step.completed", "step.failed", "check.completed",
	"integrate.completed", "integrate.failed", "verify.completed",
	"decision.recorded", "delivery.started", "delivery.completed", "run.finished",
]);

export function makeEvent<I extends JournalInput>(input: I, now = new Date()): Extract<JournalEvent, { t: I["t"] }> {
	const { t, ...fields } = input;
	return { v: JOURNAL_SCHEMA_VERSION, t, at: now.toISOString(), ...fields } as unknown as Extract<JournalEvent, { t: I["t"] }>;
}

export function isKnownEvent(value: unknown): value is JournalEvent {
	return isPlainObject(value) && value.v === JOURNAL_SCHEMA_VERSION && typeof value.t === "string" && EVENT_TYPES.has(value.t) && typeof value.at === "string";
}
