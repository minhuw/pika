import { structuredPatch, type StructuredPatch, type StructuredPatchHunk } from "diff";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LintFinding } from "./lint.ts";

export const STRUCTURED_UI_KEY = Symbol.for("pi-pika.structured-ui");

export const CHOICES = { apply: "Apply", reject: "Reject", note: "Reject with a note" } as const;
export type ReviewChoice = (typeof CHOICES)[keyof typeof CHOICES];
export const REVIEW_CHOICES: readonly ReviewChoice[] = [CHOICES.apply, CHOICES.reject, CHOICES.note];

export interface ReviewInput {
	path: string;
	tool: "edit" | "write";
	before: string;
	after: string;
	existed: boolean;
	added: { findings: LintFinding[] } | { error: string };
}

export interface DiffStats {
	added: number;
	removed: number;
	hunks: number;
}

export interface DiffReviewPayload {
	path: string;
	tool: "edit" | "write";
	action: "creates" | "rewrites" | "edits";
	before: string;
	after: string;
	existed: boolean;
	stats: DiffStats;
	added: { findings: LintFinding[] } | { error: string };
	choices: readonly ReviewChoice[];
}

export interface ReviewDecision {
	choice: ReviewChoice;
	note?: string;
}

export type StructuredUiRequestFn = (
	kind: string,
	payload: unknown,
	options?: { signal?: AbortSignal },
) => Promise<unknown>;

export type StructuredUiBridge =
	| StructuredUiRequestFn
	| {
			request: StructuredUiRequestFn;
	  };

export const DEFAULT_CONTEXT = 3;
/** The new findings the dialog lists at most. */
export const MAX_FINDINGS = 10;
export const NO_NEWLINE_MARKER = "\\ No newline at end of file";

export function lineText(text: string): string {
	const lf = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	return lf === "" ? "" : lf.endsWith("\n") ? lf : `${lf}\n`;
}

export function reviewAction(tool: "edit" | "write", existed: boolean): "creates" | "rewrites" | "edits" {
	return !existed ? "creates" : tool === "write" ? "rewrites" : "edits";
}

export function diffPatch(
	before: string,
	after: string,
	context = DEFAULT_CONTEXT,
	fileName = "",
): StructuredPatch | undefined {
	const oldStr = lineText(before);
	const newStr = lineText(after);
	if (oldStr === newStr) return undefined;
	return structuredPatch(fileName, fileName, oldStr, newStr, undefined, undefined, { context });
}

export function hunkHeader(hunk: Pick<StructuredPatchHunk, "oldStart" | "oldLines" | "newStart" | "newLines">): string {
	const oldStart = hunk.oldLines === 0 ? hunk.oldStart - 1 : hunk.oldStart;
	const newStart = hunk.newLines === 0 ? hunk.newStart - 1 : hunk.newStart;
	return `@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@`;
}

export function diffStats(before: string, after: string, context = DEFAULT_CONTEXT): DiffStats {
	const patch = diffPatch(before, after, context);
	if (!patch) return { added: 0, removed: 0, hunks: 0 };
	let added = 0;
	let removed = 0;
	for (const hunk of patch.hunks) {
		for (const line of hunk.lines) {
			if (line === NO_NEWLINE_MARKER) continue;
			if (line.startsWith("+")) added++;
			else if (line.startsWith("-")) removed++;
		}
	}
	return { added, removed, hunks: patch.hunks.length };
}

function getStructuredUiRequest(): StructuredUiRequestFn | undefined {
	const raw = (globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY] as StructuredUiBridge | undefined;
	if (typeof raw === "function") return raw;
	if (raw && typeof raw === "object" && typeof raw.request === "function") {
		return raw.request.bind(raw);
	}
	return undefined;
}

export function hasStructuredUiBridge(): boolean {
	return getStructuredUiRequest() !== undefined;
}

function normalizeReviewResponse(raw: unknown): ReviewDecision | undefined {
	if (raw === CHOICES.apply || raw === "apply") return { choice: CHOICES.apply };
	if (raw === CHOICES.reject || raw === "reject") return { choice: CHOICES.reject };
	if (raw === CHOICES.note || raw === "note") return { choice: CHOICES.note };
	if (raw && typeof raw === "object") {
		const record = raw as { choice?: unknown; action?: unknown; decision?: unknown; approved?: unknown; note?: unknown };
		const note = typeof record.note === "string" ? record.note : undefined;
		const token = record.choice ?? record.action ?? record.decision;
		if (token === CHOICES.apply || token === "apply" || record.approved === true) {
			return { choice: CHOICES.apply };
		}
		if (token === CHOICES.note || token === "note") {
			return { choice: CHOICES.note, ...(note !== undefined ? { note } : {}) };
		}
		if (token === CHOICES.reject || token === "reject" || record.approved === false) {
			return { choice: CHOICES.reject, ...(note !== undefined ? { note } : {}) };
		}
	}
	return undefined;
}

/**
 * Requests a native RFC-004 `diff_review` card over `Symbol.for("pi-pika.structured-ui")` when available.
 * Returns `undefined` when aborted, dismissed, or when no structured UI bridge is installed.
 */
export async function promptReviewDialog(
	_ctx: Pick<ExtensionContext, "ui">,
	input: ReviewInput,
	signal?: AbortSignal,
): Promise<ReviewDecision | undefined> {
	if (signal?.aborted) return undefined;
	const request = getStructuredUiRequest();
	if (!request) return undefined;
	const payload: DiffReviewPayload = {
		path: input.path,
		tool: input.tool,
		action: reviewAction(input.tool, input.existed),
		before: input.before,
		after: input.after,
		existed: input.existed,
		stats: diffStats(input.before, input.after),
		added: input.added,
		choices: [...REVIEW_CHOICES],
	};
	try {
		const answer = await request("diff_review", payload, { signal });
		if (signal?.aborted) return undefined;
		return normalizeReviewResponse(answer);
	} catch {
		return undefined;
	}
}
