/**
 * `/memory log`: the memory activity of the current branch, oldest first: the index pinned
 * at the session's start, every `memory_read`, `memory_save`, and `memory_forget` call with its result, and how the
 * dreams this session asked for ended. Every string shown is stripped of terminal sequences and control characters.
 */
import type { ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { headerField, sanitize } from "../relay/protocol.ts";
import type { DreamMode, Outcome } from "./dream/run.ts";
import { DREAM_ENTRY, type DreamRecord, type MemoryPin, PIN_ENTRY } from "./entries.ts";
import { firstLine, type ReadDetails, readFilters, saveAction, writeSummary } from "./tools.ts";

export type MemoryTool = "memory_read" | "memory_save" | "memory_forget";
const TOOLS: ReadonlySet<string> = new Set<MemoryTool>(["memory_read", "memory_save", "memory_forget"]);

export interface CallResult { text: string; isError: boolean; details?: unknown }
/** A dream entry as read; a change may carry the note's title, which the entries pika writes leave out. */
export type DreamItem = Omit<DreamRecord, "changes"> & { changes: (DreamRecord["changes"][number] & { title?: string })[] };
export type MemoryLogItem =
	| { kind: "pin"; at: string; pin: MemoryPin }
	/** A tool call; `result` is missing while it runs, or when it was aborted before it had one. */
	| { kind: "call"; at: string; tool: MemoryTool; id: string; args: Record<string, unknown>; result?: CallResult }
	| { kind: "dream"; at: string; dream: DreamItem };
type Call = Extract<MemoryLogItem, { kind: "call" }>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const text = (value: unknown) => isString(value) ? value : "";
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;

function readPin(data: unknown): MemoryPin | undefined {
	if (!isObject(data) || (!isString(data.index) && data.index !== null)) return undefined;
	return {
		index: data.index, fetchedAt: text(data.fetchedAt),
		...(isString(data.project) ? { project: data.project } : {}), ...(isString(data.repository) ? { repository: data.repository } : {}), ...(isString(data.error) ? { error: data.error } : {}),
	};
}

function readDream(data: unknown): DreamItem | undefined {
	if (!isObject(data) || !isString(data.outcome)) return undefined;
	return {
		leaseId: text(data.leaseId), mode: text(data.mode) as DreamMode, outcome: data.outcome as Outcome, reason: text(data.reason), startedAt: text(data.startedAt), endedAt: text(data.endedAt),
		...(isString(data.scope) ? { scope: data.scope } : {}),
		sessions: Array.isArray(data.sessions) ? data.sessions.filter(isString) : [],
		batches: count(data.batches), notesChanged: count(data.notesChanged), discarded: count(data.discarded), uncertain: count(data.uncertain), turns: count(data.turns), tokens: count(data.tokens),
		...(isString(data.childSessionId) ? { childSessionId: data.childSessionId } : {}),
		model: text(data.model),
		changes: Array.isArray(data.changes)
			? data.changes.filter(isObject).map((change) => ({
				noteId: text(change.noteId), revision: count(change.revision), action: change.action === "forget" ? "forget" as const : "save" as const, created: change.created === true,
				...(isString(change.title) ? { title: change.title } : {}),
			}))
			: [],
	};
}

const contentText = (content: unknown) => Array.isArray(content)
	? content.map((part) => isObject(part) ? part.type === "text" ? text(part.text) : part.type === "image" ? "[image]" : "" : "").join("\n")
	: text(content);

/** The memory activity of `entries` in order; entries it cannot read are left out. */
export function memoryLogItems(entries: readonly SessionEntry[]): MemoryLogItem[] {
	const items: MemoryLogItem[] = [];
	const calls = new Map<string, Call>();
	for (const entry of entries) {
		if (entry.type === "custom") {
			if (entry.customType === PIN_ENTRY) {
				const pin = readPin(entry.data);
				if (pin) items.push({ kind: "pin", at: pin.fetchedAt || entry.timestamp, pin });
			} else if (entry.customType === DREAM_ENTRY) {
				const dream = readDream(entry.data);
				if (dream) items.push({ kind: "dream", at: dream.endedAt || entry.timestamp, dream });
			}
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message as unknown as Record<string, unknown>;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (!isObject(block) || block.type !== "toolCall" || !isString(block.name) || !TOOLS.has(block.name) || !isString(block.id) || !block.id) continue;
				const call: Call = { kind: "call", at: entry.timestamp, tool: block.name as MemoryTool, id: block.id, args: isObject(block.arguments) ? block.arguments : {} };
				calls.set(call.id, call);
				items.push(call);
			}
		} else if (message.role === "toolResult" && isString(message.toolCallId)) {
			const call = calls.get(message.toolCallId);
			if (!call || call.result) continue;
			call.result = { text: contentText(message.content), isError: message.isError === true, ...(message.details !== undefined ? { details: message.details } : {}) };
		}
	}
	return items;
}

/** How many notes an index lists: the server writes one `- title — hook [id]` line per note, under `#` and `##` headings. */
export const indexNotes = (index: string): number => index.split("\n").filter((line) => line.startsWith("- ")).length;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function formatCallOutcome(call: Call): string {
	const { result } = call;
	if (!result) return "no result";
	const body = sanitize(result.text);
	if (result.isError) return `error: ${headerField(firstLine(body)) || "failed"}`;
	if (call.tool === "memory_read") {
		const ids = (result.details as ReadDetails | undefined)?.noteIds;
		if (!Array.isArray(ids)) return headerField(firstLine(body));
		return ids.length ? plural(ids.length, "note") : "no notes";
	}
	const action = call.tool === "memory_forget" ? "forgot" : saveAction(call.args);
	return headerField(writeSummary(action, result.details, body, true));
}

/** Formats memory log items as headless plain text for notifications and Workspace output. */
export function formatMemoryLog(items: readonly MemoryLogItem[]): string {
	return items.map((item) => {
		if (item.kind === "pin") {
			const idx = isString(item.pin.index) ? sanitize(item.pin.index) : null;
			const notes = idx === null ? 0 : indexNotes(idx);
			const summary = idx === null ? "no memory section" : idx ? plural(notes, "note") : "empty index";
			return `[${item.at}] session start: ${summary}${item.pin.error ? ` (${headerField(item.pin.error)})` : ""}`;
		}
		if (item.kind === "dream") {
			const { dream } = item;
			return `[${item.at}] dream ${headerField(dream.outcome) || "ended"}: ${plural(dream.notesChanged, "note")} changed, ${dream.sessions.length} session(s) reviewed${dream.reason ? ` (${headerField(dream.reason)})` : ""}`;
		}
		const { args, tool } = item;
		const one = (key: string) => isString(args[key]) ? headerField(args[key]) : "";
		let detail: string;
		if (tool === "memory_read") {
			const ids = Array.isArray(args.ids) ? args.ids.filter(isString).map(headerField).filter(Boolean) : [];
			detail = readFilters({ ids, query: one("query"), category: one("category"), scope: one("scope"), tier: one("tier") }) || "all notes";
		} else if (tool === "memory_save") {
			detail = `${one("title")} (${one("scope") || "?"})`;
		} else {
			detail = one("id");
		}
		return `[${item.at}] ${tool} ${detail} -> ${formatCallOutcome(item)}`;
	}).join("\n");
}

/** Headless `/memory log` display via `ctx.ui.notify`. */
export async function showMemoryLog(context: ExtensionCommandContext, items: readonly MemoryLogItem[]): Promise<void> {
	if (!items.length) {
		context.ui.notify("No memory activity on this branch.", "info");
		return;
	}
	context.ui.notify(`Memory log (${plural(items.length, "event")}):\n${formatMemoryLog(items)}`, "info");
}
