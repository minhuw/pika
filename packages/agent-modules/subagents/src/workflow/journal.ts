/**
 * journal.ts — JSONL prefix-replay journal for resuming workflow runs.
 */

import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

export interface WorkflowJournalEntry {
	index: number;
	key: string;
	ok: boolean;
	text?: string;
	resumed?: true;
}

export interface JournalKeyInput {
	prompt: string;
	label?: string;
	model?: string;
	agentType?: string;
	effort?: string;
	isolation?: string;
	gate?: string;
	resume?: string;
	schema?: string;
}

/** Stable sha256 prefix hash of a call's payload (field order fixed; schema appended only when set). */
export function journalKey(input: JournalKeyInput): string {
	const canonical = JSON.stringify([
		input.prompt,
		input.label ?? null,
		input.model ?? null,
		input.agentType ?? null,
		input.effort ?? null,
		input.isolation ?? null,
		input.gate ?? null,
		input.resume ?? null,
		...(input.schema !== undefined ? [input.schema] : []),
	]);
	return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/** Read a JSONL journal file sorted by index, ignoring missing files or truncated lines. */
export function readJournal(path: string): WorkflowJournalEntry[] {
	let raw: string;
	try {
		raw = readFileSync(path, "utf-8");
	} catch {
		return [];
	}

	const entries: WorkflowJournalEntry[] = [];
	for (const line of raw.split("\n")) {
		if (line.trim() === "") continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (isEntry(parsed)) entries.push(parsed);
		} catch {
			/* ignore torn/invalid line */
		}
	}
	return entries.sort((a, b) => a.index - b.index);
}

/** Best-effort append of one settled entry. */
export function appendJournal(path: string, entry: WorkflowJournalEntry): void {
	try {
		appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf-8");
	} catch {
		/* non-fatal */
	}
}

function isEntry(value: unknown): value is WorkflowJournalEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	return (
		Number.isInteger(entry.index) &&
		(entry.index as number) >= 0 &&
		typeof entry.key === "string" &&
		typeof entry.ok === "boolean" &&
		(entry.text === undefined || typeof entry.text === "string") &&
		(entry.resumed === undefined || entry.resumed === true)
	);
}
