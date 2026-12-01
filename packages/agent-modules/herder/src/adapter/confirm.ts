import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const STRUCTURED_UI_KEY = Symbol.for("pi-pika.structured-ui");

/** A deliberate yes or no, or undefined when the dialog closed without an answer (dismissed or aborted). */
export type Answer = boolean | undefined;

export type GoalChoice = "approve" | "reject" | "reject_note";
export type GoalReviewOutcome = { choice: "approve" | "reject"; note?: string } | undefined;

export interface HerderReviewPayload {
	variant: "confirm" | "delivery" | "goal";
	title: string;
	body?: string;
	summary?: string;
	goalMarkdown?: string;
	footerNote?: string;
}

type StructuredUiRequestFn = (
	kind: string,
	payload: unknown,
	options?: { signal?: AbortSignal },
) => Promise<unknown>;

type StructuredUiBridge =
	| StructuredUiRequestFn
	| {
			request: StructuredUiRequestFn;
	  };

function getStructuredUiRequest(): StructuredUiRequestFn | undefined {
	const raw = (globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY] as StructuredUiBridge | undefined;
	if (typeof raw === "function") return raw;
	if (raw && typeof raw === "object" && typeof raw.request === "function") {
		return raw.request.bind(raw);
	}
	return undefined;
}

function normalizeBooleanAnswer(raw: unknown): Answer {
	if (typeof raw === "boolean") return raw;
	if (raw === "approve" || raw === "yes") return true;
	if (raw === "reject" || raw === "no") return false;
	if (raw && typeof raw === "object") {
		const record = raw as { approved?: unknown; confirmed?: unknown; decision?: unknown; choice?: unknown; action?: unknown };
		if (typeof record.approved === "boolean") return record.approved;
		if (typeof record.confirmed === "boolean") return record.confirmed;
		const token = record.decision ?? record.choice ?? record.action;
		if (typeof token === "boolean") return token;
		if (token === "approve" || token === "yes") return true;
		if (token === "reject" || token === "no") return false;
	}
	return undefined;
}

function normalizeGoalChoice(raw: unknown): { choice: GoalChoice; note?: string } | undefined {
	if (raw === true || raw === "approve") return { choice: "approve" };
	if (raw === false || raw === "reject") return { choice: "reject" };
	if (raw === "reject_note") return { choice: "reject_note" };
	if (raw && typeof raw === "object") {
		const record = raw as { decision?: unknown; choice?: unknown; action?: unknown; approved?: unknown; note?: unknown };
		const note = typeof record.note === "string" ? record.note : undefined;
		const token = record.decision ?? record.choice ?? record.action;
		if (token === "approve" || record.approved === true) return { choice: "approve" };
		if (token === "reject_note") return { choice: "reject_note", ...(note !== undefined ? { note } : {}) };
		if (token === "reject" || record.approved === false) return { choice: "reject", ...(note !== undefined ? { note } : {}) };
	}
	return undefined;
}

async function requestHerderReview(
	payload: HerderReviewPayload,
	signal: AbortSignal | undefined,
): Promise<{ handled: boolean; value?: unknown }> {
	const request = getStructuredUiRequest();
	if (!request) return { handled: false };
	if (signal?.aborted) return { handled: true, value: undefined };
	try {
		const value = await request("herder_review", payload, { signal });
		return { handled: true, value: signal?.aborted ? undefined : value };
	} catch {
		return { handled: true, value: undefined };
	}
}

/**
 * Confirmation prompt: routes through `Symbol.for("pi-pika.structured-ui")` (`herder_review`) when present,
 * falling back cleanly to headless `ctx.ui.confirm`.
 */
export async function confirmLong(ctx: ExtensionContext, title: string, body: string, signal?: AbortSignal): Promise<Answer> {
	if (signal?.aborted) return undefined;
	const structured = await requestHerderReview({ variant: "confirm", title, body }, signal);
	if (structured.handled) return normalizeBooleanAnswer(structured.value);
	return ctx.ui.confirm(title, body, { signal });
}

/**
 * Confirms delivery: routes through `Symbol.for("pi-pika.structured-ui")` (`herder_review`) when present,
 * falling back cleanly to headless `ctx.ui.confirm`.
 */
export async function confirmDelivery(ctx: ExtensionContext, title: string, summary: string, signal?: AbortSignal): Promise<Answer> {
	if (signal?.aborted) return undefined;
	const structured = await requestHerderReview({ variant: "delivery", title, summary }, signal);
	if (structured.handled) return normalizeBooleanAnswer(structured.value);
	return ctx.ui.confirm(title, summary, { signal });
}

/**
 * Reviews `goal.md`: routes through `Symbol.for("pi-pika.structured-ui")` (`herder_review`) when present,
 * falling back cleanly to headless `ctx.ui.confirm`.
 */
export async function reviewGoal(
	ctx: ExtensionContext,
	title: string,
	goalMarkdown: string,
	footerNote = "The goal is frozen once approved.",
	signal?: AbortSignal,
): Promise<GoalReviewOutcome> {
	if (signal?.aborted) return undefined;
	const structured = await requestHerderReview({ variant: "goal", title, goalMarkdown, footerNote }, signal);
	if (structured.handled) {
		const normalized = normalizeGoalChoice(structured.value);
		if (!normalized) return undefined;
		if (normalized.choice === "approve") return { choice: "approve" };
		if (normalized.choice === "reject") {
			const trimmed = normalized.note?.trim();
			return trimmed ? { choice: "reject", note: trimmed } : { choice: "reject" };
		}
		if (normalized.note !== undefined) {
			const trimmed = normalized.note.trim();
			return trimmed ? { choice: "reject", note: trimmed } : { choice: "reject" };
		}
		const rawNote = typeof ctx.ui.input === "function"
			? await ctx.ui.input("What should change in goal.md?", "a note for the agent", { signal })
			: undefined;
		if (signal?.aborted) return undefined;
		const note = rawNote?.trim();
		return note ? { choice: "reject", note } : { choice: "reject" };
	}

	const body = footerNote ? `${goalMarkdown.trim()}\n\n${footerNote}` : goalMarkdown.trim();
	const confirmed = await ctx.ui.confirm(title, body, { signal });
	if (signal?.aborted) return undefined;
	return { choice: confirmed ? "approve" : "reject" };
}
