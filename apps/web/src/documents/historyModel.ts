/**
 * Pure helpers shared by cloud version history and local file history: local calendar day folds, search matching,
 * row summaries, and bounded paging limits.
 */
import type { AgentChange, Author, DocumentVersion } from "@pika/documents";
import { formatDateTime } from "../lib/format";
import { type DraftEntry, type GitLogEntry, sanitize } from "../nodes/contract";

export const HISTORY_PAGE_LIMIT = 200;
export const HISTORY_MAX_AUTO_PAGES = 20;
export const LOCAL_HISTORY_PAGE_LIMIT = 100;
export const LOCAL_HISTORY_MAX_AUTO_PAGES = 20;
/** Rows of today shown before "Show N more from today". */
export const TODAY_PREVIEW_ROWS = 10;
/** Distance from the bottom of the scroll body at which the next page loads. */
export const AUTO_LOAD_NEAR_BOTTOM_PX = 64;
/** How close an agent change has to be to a version's time to name its summary on older servers. */
const SUMMARY_MATCH_MS = 2 * 60 * 1000;
const SUMMARY_CHARS = 120;

const DAY_FORMAT = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" });
const HISTORY_TIME = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
/** Retain the one-line retention note only once a history is long or older than the full-retention window. */
export const HISTORY_RETENTION_AGE_MS = 48 * 60 * 60 * 1000;

/** Local clock time without seconds, e.g. `3:14 AM`. */
export function formatHistoryTime(iso: string | number | null | undefined): string {
	if (iso === null || iso === undefined) return "";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	return HISTORY_TIME.format(date);
}

export function showRetentionNote(count: number, oldestAt: number | undefined, now: number = Date.now()): boolean {
	return count > 10 || (oldestAt !== undefined && now - oldestAt > HISTORY_RETENTION_AGE_MS);
}

export interface HistoryDayState {
	readonly expandedDays: ReadonlySet<string>;
	readonly closedDays: ReadonlySet<string>;
}

const sameDay = (a: Date, b: Date): boolean =>
	a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** Local calendar day key (`YYYY-MM-DD`). */
export function dayKeyOf(timestamp: number): string {
	const date = new Date(timestamp);
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${date.getFullYear()}-${month}-${day}`;
}

/** `Today`, `Yesterday`, or a local date such as `Tue, Dec 29`. */
export function dayLabelOf(timestamp: number, now: number = Date.now()): string {
	const date = new Date(timestamp);
	const today = new Date(now);
	if (sameDay(date, today)) return "Today";
	const yesterday = new Date(now);
	yesterday.setDate(today.getDate() - 1);
	if (sameDay(date, yesterday)) return "Yesterday";
	return DAY_FORMAT.format(date);
}

/** Today is open unless closed; older days are closed until opened. */
export function isDayOpen(state: HistoryDayState, dayKey: string, todayKey: string): boolean {
	if (state.closedDays.has(dayKey)) return false;
	if (dayKey === todayKey) return true;
	return state.expandedDays.has(dayKey);
}

export function cleanHistoryText(text: string | undefined, max = SUMMARY_CHARS): string | undefined {
	if (!text) return undefined;
	const cleaned = sanitize(text).replace(/\s+/g, " ").trim();
	if (!cleaned) return undefined;
	return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

export function matchesHistoryQuery(parts: readonly (string | undefined)[], query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	return parts.some((part) => part !== undefined && part.toLowerCase().includes(needle));
}

/** One concise summary of what an agent changed before this version, when the version itself has none. */
export function versionSummaryOf(version: DocumentVersion, changes: readonly AgentChange[] | undefined): string | undefined {
	const own = cleanHistoryText(version.summary);
	if (own) return own;
	if (!changes?.length) return undefined;
	let best: { distance: number; summary: string } | undefined;
	for (const change of changes) {
		const distance = Math.abs(change.createdAt - version.createdAt);
		if (distance > SUMMARY_MATCH_MS) continue;
		const summary = cleanHistoryText(change.summary);
		if (!summary) continue;
		if (!best || distance < best.distance) best = { distance, summary };
	}
	return best?.summary;
}

export interface VersionFilterOptions {
	namedOnly: boolean;
	query: string;
	nameOf: (author: Author) => string;
	changes?: readonly AgentChange[] | undefined;
}

/** Versions matching the Named filter and search query, in list order (newest first). */
export function filterVersionList(versions: readonly DocumentVersion[], options: VersionFilterOptions): DocumentVersion[] {
	const { namedOnly, query, nameOf, changes } = options;
	const searching = query.trim().length > 0;
	return versions.filter((version) => {
		if (namedOnly && !version.name) return false;
		if (!searching) return true;
		return matchesHistoryQuery(
			[
				version.name,
				version.authors.map(nameOf).join(", "),
				formatDateTime(version.createdAt),
				formatHistoryTime(version.createdAt),
				dayLabelOf(version.createdAt),
				versionSummaryOf(version, changes),
			],
			query,
		);
	});
}

export type LocalHistoryEntry =
	| { kind: "draft"; id: string; timestamp: number; entry: DraftEntry }
	| { kind: "commit"; id: string; timestamp: number; entry: GitLogEntry };

export const shortCommit = (commit: string): string => commit.slice(0, 7);

export function localDraftEntry(entry: DraftEntry): LocalHistoryEntry {
	return { kind: "draft", id: `draft:${entry.id}`, timestamp: entry.timestamp, entry };
}

export function localCommitEntry(entry: GitLogEntry): LocalHistoryEntry {
	return { kind: "commit", id: `commit:${entry.commit}`, timestamp: entry.timestamp, entry };
}

/** Post-HEAD drafts first (newest first), then Git commits in the order Git returned them (newest first). */
export function localEntriesOf(state: { drafts: readonly DraftEntry[]; commits: readonly GitLogEntry[] }): LocalHistoryEntry[] {
	const drafts = [...state.drafts].sort((a, b) => b.timestamp - a.timestamp).map(localDraftEntry);
	return [...drafts, ...state.commits.map(localCommitEntry)];
}

export function localEntryTitle(entry: LocalHistoryEntry): string {
	if (entry.kind === "draft") {
		return cleanHistoryText(entry.entry.summary) ?? `Draft · ${formatHistoryTime(entry.timestamp)}`;
	}
	return cleanHistoryText(entry.entry.subject) || shortCommit(entry.entry.commit);
}

export function matchesLocalEntry(entry: LocalHistoryEntry, query: string): boolean {
	if (!query.trim()) return true;
	const date = [formatDateTime(entry.timestamp), formatHistoryTime(entry.timestamp), dayLabelOf(entry.timestamp)];
	if (entry.kind === "draft") {
		return matchesHistoryQuery([entry.entry.summary, entry.entry.actor, ...date], query);
	}
	return matchesHistoryQuery(
		[
			entry.entry.subject,
			entry.entry.author,
			entry.entry.commit,
			shortCommit(entry.entry.commit),
			entry.entry.path,
			...date,
		],
		query,
	);
}

export function filterLocalEntries(entries: readonly LocalHistoryEntry[], query: string): LocalHistoryEntry[] {
	if (!query.trim()) return [...entries];
	return entries.filter((entry) => matchesLocalEntry(entry, query));
}
