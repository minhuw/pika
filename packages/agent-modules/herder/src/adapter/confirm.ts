import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getStructuredUiRequest, RUNTIME_REGISTRY_KEYS } from "../../../runtime-registry.ts";

export const STRUCTURED_UI_KEY = RUNTIME_REGISTRY_KEYS.structuredUi;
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

const boolToken = (value: unknown): Answer =>
	typeof value === "boolean" ? value : value === "approve" || value === "yes" ? true : value === "reject" || value === "no" ? false : undefined;

function normalizeBooleanAnswer(raw: unknown): Answer {
	const direct = boolToken(raw);
	if (direct !== undefined) return direct;
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as { approved?: unknown; confirmed?: unknown; decision?: unknown; choice?: unknown; action?: unknown };
	return typeof r.approved === "boolean" ? r.approved : typeof r.confirmed === "boolean" ? r.confirmed : boolToken(r.decision ?? r.choice ?? r.action);
}

function normalizeGoalChoice(raw: unknown): { choice: GoalChoice; note?: string } | undefined {
	if (raw === true || raw === "approve") return { choice: "approve" };
	if (raw === false || raw === "reject") return { choice: "reject" };
	if (raw === "reject_note") return { choice: "reject_note" };
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as { decision?: unknown; choice?: unknown; action?: unknown; approved?: unknown; note?: unknown };
	const note = typeof r.note === "string" ? { note: r.note } : {};
	const token = r.decision ?? r.choice ?? r.action;
	if (token === "approve" || r.approved === true) return { choice: "approve" };
	if (token === "reject_note") return { choice: "reject_note", ...note };
	if (token === "reject" || r.approved === false) return { choice: "reject", ...note };
	return undefined;
}

async function requestHerderReview(payload: HerderReviewPayload, signal: AbortSignal | undefined): Promise<{ handled: boolean; value?: unknown }> {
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

async function confirmReview(ctx: ExtensionContext, payload: HerderReviewPayload, fallbackBody: string, signal?: AbortSignal): Promise<Answer> {
	if (signal?.aborted) return undefined;
	const structured = await requestHerderReview(payload, signal);
	return structured.handled ? normalizeBooleanAnswer(structured.value) : ctx.ui.confirm(payload.title, fallbackBody, { signal });
}

export const confirmLong = (ctx: ExtensionContext, title: string, body: string, signal?: AbortSignal): Promise<Answer> =>
	confirmReview(ctx, { variant: "confirm", title, body }, body, signal);

export const confirmDelivery = (ctx: ExtensionContext, title: string, summary: string, signal?: AbortSignal): Promise<Answer> =>
	confirmReview(ctx, { variant: "delivery", title, summary }, summary, signal);

const rejectWith = (note?: string): GoalReviewOutcome => {
	const trimmed = note?.trim();
	return trimmed ? { choice: "reject", note: trimmed } : { choice: "reject" };
};

export async function reviewGoal(
	ctx: ExtensionContext, title: string, goalMarkdown: string, footerNote = "The goal is frozen once approved.", signal?: AbortSignal,
): Promise<GoalReviewOutcome> {
	if (signal?.aborted) return undefined;
	const structured = await requestHerderReview({ variant: "goal", title, goalMarkdown, footerNote }, signal);
	if (structured.handled) {
		const normalized = normalizeGoalChoice(structured.value);
		if (!normalized) return undefined;
		if (normalized.choice === "approve") return { choice: "approve" };
		if (normalized.choice === "reject" || normalized.note !== undefined) return rejectWith(normalized.note);
		const rawNote = typeof ctx.ui.input === "function"
			? await ctx.ui.input("What should change in goal.md?", "a note for the agent", { signal })
			: undefined;
		return signal?.aborted ? undefined : rejectWith(rawNote);
	}
	const body = footerNote ? `${goalMarkdown.trim()}\n\n${footerNote}` : goalMarkdown.trim();
	const confirmed = await ctx.ui.confirm(title, body, { signal });
	return signal?.aborted ? undefined : { choice: confirmed ? "approve" : "reject" };
}
