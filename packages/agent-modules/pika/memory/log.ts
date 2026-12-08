import type { ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { headerField, sanitize } from "../relay/protocol.ts";
import { isRecord, omitUndefined, plural } from "../util.ts";
import type { DreamMode, Outcome } from "./dream/run.ts";
import { DREAM_ENTRY, type DreamRecord, type MemoryPin, PIN_ENTRY } from "./entries.ts";
import { firstLine, type ReadDetails, readFilters, saveAction, writeSummary } from "./tools.ts";

export type MemoryTool = "memory_read" | "memory_save" | "memory_forget";
const TOOLS: ReadonlySet<string> = new Set<MemoryTool>(["memory_read", "memory_save", "memory_forget"]);

export interface CallResult { text: string; isError: boolean; details?: unknown }
export type DreamItem = Omit<DreamRecord, "changes"> & { changes: (DreamRecord["changes"][number] & { title?: string })[] };
export type MemoryLogItem =
	| { kind: "pin"; at: string; pin: MemoryPin }
	| { kind: "call"; at: string; tool: MemoryTool; id: string; args: Record<string, unknown>; result?: CallResult }
	| { kind: "dream"; at: string; dream: DreamItem };
type Call = Extract<MemoryLogItem, { kind: "call" }>;

const isString = (v: unknown): v is string => typeof v === "string";
const optStr = (v: unknown): string | undefined => (isString(v) ? v : undefined);
const text = (v: unknown) => (isString(v) ? v : "");
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function readPin(data: unknown): MemoryPin | undefined {
	if (!isRecord(data) || (!isString(data.index) && data.index !== null)) return undefined;
	return omitUndefined({ index: data.index, fetchedAt: text(data.fetchedAt), project: optStr(data.project), repository: optStr(data.repository), error: optStr(data.error) });
}

function readDream(data: unknown): DreamItem | undefined {
	if (!isRecord(data) || !isString(data.outcome)) return undefined;
	return omitUndefined({
		leaseId: text(data.leaseId), mode: text(data.mode) as DreamMode, outcome: data.outcome as Outcome,
		reason: text(data.reason), startedAt: text(data.startedAt), endedAt: text(data.endedAt), scope: optStr(data.scope),
		sessions: Array.isArray(data.sessions) ? data.sessions.filter(isString) : [],
		batches: count(data.batches), notesChanged: count(data.notesChanged), discarded: count(data.discarded),
		uncertain: count(data.uncertain), turns: count(data.turns), tokens: count(data.tokens),
		childSessionId: optStr(data.childSessionId), model: text(data.model),
		changes: Array.isArray(data.changes)
			? data.changes.filter(isRecord).map((c) => omitUndefined({
				noteId: text(c.noteId), revision: count(c.revision),
				action: c.action === "forget" ? ("forget" as const) : ("save" as const), created: c.created === true, title: optStr(c.title),
			}))
			: [],
	});
}

const contentText = (content: unknown) => Array.isArray(content)
	? content.map((p) => (isRecord(p) ? (p.type === "text" ? text(p.text) : p.type === "image" ? "[image]" : "") : "")).join("\n")
	: text(content);

export function memoryLogItems(entries: readonly SessionEntry[]): MemoryLogItem[] {
	const items: MemoryLogItem[] = [];
	const calls = new Map<string, Call>();
	for (const entry of entries) {
		if (entry.type === "custom") {
			const pin = entry.customType === PIN_ENTRY ? readPin(entry.data) : undefined;
			if (pin) items.push({ kind: "pin", at: pin.fetchedAt || entry.timestamp, pin });
			const dream = entry.customType === DREAM_ENTRY ? readDream(entry.data) : undefined;
			if (dream) items.push({ kind: "dream", at: dream.endedAt || entry.timestamp, dream });
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message as unknown as Record<string, unknown>;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (!isRecord(block) || block.type !== "toolCall" || !isString(block.name) || !TOOLS.has(block.name) || !isString(block.id) || !block.id) continue;
				const call: Call = { kind: "call", at: entry.timestamp, tool: block.name as MemoryTool, id: block.id, args: isRecord(block.arguments) ? block.arguments : {} };
				calls.set(call.id, call);
				items.push(call);
			}
		} else if (message.role === "toolResult" && isString(message.toolCallId)) {
			const call = calls.get(message.toolCallId);
			if (!call || call.result) continue;
			call.result = omitUndefined({ text: contentText(message.content), isError: message.isError === true, details: message.details });
		}
	}
	return items;
}

export const indexNotes = (index: string): number => index.split("\n").filter((line) => line.startsWith("- ")).length;

function formatCallOutcome(call: Call): string {
	const { result } = call;
	if (!result) return "no result";
	const body = sanitize(result.text);
	if (result.isError) return `error: ${headerField(firstLine(body)) || "failed"}`;
	if (call.tool === "memory_read") {
		const ids = (result.details as ReadDetails | undefined)?.noteIds;
		return Array.isArray(ids) ? (ids.length ? plural(ids.length, "note") : "no notes") : headerField(firstLine(body));
	}
	return headerField(writeSummary(call.tool === "memory_forget" ? "forgot" : saveAction(call.args), result.details, body, true));
}

export function formatMemoryLog(items: readonly MemoryLogItem[]): string {
	return items.map((item) => {
		if (item.kind === "pin") {
			const idx = isString(item.pin.index) ? sanitize(item.pin.index) : null;
			const summary = idx === null ? "no memory section" : idx ? plural(indexNotes(idx), "note") : "empty index";
			return `[${item.at}] session start: ${summary}${item.pin.error ? ` (${headerField(item.pin.error)})` : ""}`;
		}
		if (item.kind === "dream") {
			const { dream } = item;
			return `[${item.at}] dream ${headerField(dream.outcome) || "ended"}: ${plural(dream.notesChanged, "note")} changed, ${dream.sessions.length} session(s) reviewed${dream.reason ? ` (${headerField(dream.reason)})` : ""}`;
		}
		const { args, tool } = item;
		const one = (key: string) => (isString(args[key]) ? headerField(args[key]) : "");
		const detail = tool === "memory_read"
			? readFilters({
				ids: Array.isArray(args.ids) ? args.ids.filter(isString).map(headerField).filter(Boolean) : [],
				query: one("query"), category: one("category"), scope: one("scope"), tier: one("tier"),
			}) || "all notes"
			: tool === "memory_save" ? `${one("title")} (${one("scope") || "?"})` : one("id");
		return `[${item.at}] ${tool} ${detail} -> ${formatCallOutcome(item)}`;
	}).join("\n");
}

export async function showMemoryLog(context: ExtensionCommandContext, items: readonly MemoryLogItem[]): Promise<void> {
	context.ui.notify(items.length ? `Memory log (${plural(items.length, "event")}):\n${formatMemoryLog(items)}` : "No memory activity on this branch.", "info");
}
