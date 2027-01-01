import { type CloudMessageEntry, normalizeCloudMessageEntry, toWellFormedString } from "../lib/cloud";
import { parseSurfaceContextPrefix } from "../nodes/workspace/surfaceContext";

/** How far back "Continue in a new conversation" looks for the last summary. What follows one is at most 4 MiB of context. */
export const MAX_SUMMARY_LOOKBACK_PAGES = 10;

const MAX_SUMMARY_BYTES = 24 * 1024;
const MAX_RECENT_BYTES = 8 * 1024;
const MAX_MESSAGE_BYTES = 2 * 1024;
const CUT = "\n[…]";

const byteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

/** At most `max` UTF-8 bytes from the start of `text`, with a mark where it was cut. */
function clip(text: string, max: number): string {
	const bytes = new TextEncoder().encode(text);
	if (bytes.byteLength <= max) return text;
	// `stream` holds back a character that the cut went through.
	return new TextDecoder().decode(bytes.subarray(0, max - byteLength(CUT)), { stream: true }) + CUT;
}

/** Plain text only: whole characters, and no control characters but line breaks and tabs. */
const clean = (text: string): string =>
	toWellFormedString(text)
		.replace(/\r\n?/g, "\n")
		.replace(/[^\P{Cc}\n\t]/gu, "")
		.trim();

function summaryOf(entry: CloudMessageEntry): string {
	return entry.type === "compaction" && entry.summary ? clean(entry.summary) : "";
}

export function hasCloudSummary(entries: readonly CloudMessageEntry[]): boolean {
	return entries.some((entry) => summaryOf(entry) !== "");
}

/** What the owner and the assistant said. Not thinking, tools and their results, pictures, or system text. */
function spokenLine(raw: CloudMessageEntry): string {
	const entry = normalizeCloudMessageEntry(raw) ?? raw;
	const role = entry.message?.role ?? entry.role;
	if (role !== "user" && role !== "assistant") return "";
	const content = entry.message?.content ?? entry.content;
	const parts: unknown[] = Array.isArray(content) ? content : [content];
	const text = parts
		.map((part) => {
			if (typeof part === "string") return part;
			const block = part as { type?: unknown; text?: unknown } | null | undefined;
			return block?.type === "text" && typeof block.text === "string" ? block.text : "";
		})
		.filter(Boolean)
		.join("\n");
	const said = clean(role === "user" ? parseSurfaceContextPrefix(text).text : text);
	return said ? `${role === "user" ? "User" : "Assistant"}: ${clip(said, MAX_MESSAGE_BYTES)}` : "";
}

/** The last summary of a conversation and its newest messages, short enough to start another one with. */
export function buildCloudCarryOver(name: string | null | undefined, entries: readonly CloudMessageEntry[]): string {
	const newestFirst = [...entries].reverse();
	const summary = newestFirst.map(summaryOf).find(Boolean);
	const recent: string[] = [];
	let used = 0;
	for (const entry of newestFirst) {
		const line = spokenLine(entry);
		if (!line) continue;
		used += byteLength(line);
		if (used > MAX_RECENT_BYTES) break;
		recent.unshift(line);
	}
	if (!summary && recent.length === 0) return "";
	const title = clean(name ?? "").replace(/\s+/g, " ");
	return [
		title ? `This continues the conversation “${title}”.` : "This continues an earlier conversation.",
		...(summary ? [`Summary:\n${clip(summary, MAX_SUMMARY_BYTES)}`] : []),
		...(recent.length > 0 ? [`Latest messages:\n\n${recent.join("\n\n")}`] : []),
	].join("\n\n");
}


/** Looks back for the last summary, bounded by `MAX_SUMMARY_LOOKBACK_PAGES`, using the caller's page loader and merge. */
export async function lookBackForCloudSummary(
	entries: readonly CloudMessageEntry[],
	hasMoreBefore: boolean,
	loadBefore: (beforeEntry: number) => Promise<{ items: readonly CloudMessageEntry[]; hasMoreBefore?: boolean }>,
	merge: (existing: readonly CloudMessageEntry[], incoming: readonly CloudMessageEntry[]) => readonly CloudMessageEntry[],
): Promise<readonly CloudMessageEntry[]> {
	let all = entries;
	let more = hasMoreBefore;
	for (let i = 0; more && all[0] && !hasCloudSummary(all) && i < MAX_SUMMARY_LOOKBACK_PAGES; i++) {
		const page = await loadBefore(all[0].id);
		all = merge(all, page.items);
		more = Boolean(page.hasMoreBefore) && page.items.length > 0;
	}
	return all;
}
