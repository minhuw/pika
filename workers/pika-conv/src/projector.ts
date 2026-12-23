import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import type { AssistantMessage, Message, SystemMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { sha256Hex, utf8ByteLength } from "./auth.ts";
import { sanitizeWellFormed } from "./limits.ts";
import { type FoldedSystemState, MAX_PROJECTOR_SLICE_BYTES, MAX_STUB_BYTES, MAX_USER_WIRE_BYTES } from "./types.ts";

export interface ProjectedLine {
	lineUtf8: string;
	wireBytes: number;
	pikaEntryId: string | null;
}

export interface ProjectorState {
	lastProjectedPikaId: string | null;
	lastSnapshotHash: string | null;
	foldedSystem: FoldedSystemState;
	resetAfterCompaction: boolean;
}

export function emptyFoldedSystem(): FoldedSystemState {
	return { sections: {}, tools: {} };
}

export function parseFoldedSystem(raw: string | null): FoldedSystemState {
	if (!raw) return emptyFoldedSystem();
	try {
		const parsed = JSON.parse(raw) as Partial<FoldedSystemState>;
		return {
			sections: parsed.sections && typeof parsed.sections === "object" && !Array.isArray(parsed.sections) ? { ...parsed.sections } : {},
			tools: parsed.tools && typeof parsed.tools === "object" && !Array.isArray(parsed.tools) ? { ...parsed.tools } : {},
		};
	} catch {
		return emptyFoldedSystem();
	}
}

/**
 * Strips `@earendil-works/pi-durable`'s `<summary>...</summary>` wrapper
 * (`pi-durable/dist/harness/compaction.js:12-13,393`) cleanly.
 */
export function stripCompactionSummaryWrapper(rawText: string): string {
	// Opus P2-4: locate the first `<summary>` and LAST `</summary>` (O(N), zero ReDoS) so embedded
	// `</summary>` literals inside a compaction summary do not truncate the archived summary text.
	const openIdx = rawText.indexOf("<summary>");
	if (openIdx === -1) return rawText;
	const contentStart = openIdx + "<summary>".length;
	const closeIdx = rawText.lastIndexOf("</summary>");
	if (closeIdx < contentStart) return rawText;
	return rawText.slice(contentStart, closeIdx).replace(/^\r?\n/, "").replace(/\r?\n$/, "");
}

function toIsoMs(ms: number): string {
	const safe = Number.isFinite(ms) ? ms : 0;
	return new Date(safe).toISOString();
}

function makeLfFreeLine(obj: unknown): { lineUtf8: string; wireBytes: number } {
	const sanitized = sanitizeWellFormed(obj);
	// JSON.stringify escapes literal \n as \\n; also strip any stray raw LF defensively.
	const lineUtf8 = JSON.stringify(sanitized).replace(/\n/g, "\\n");
	const wireBytes = utf8ByteLength(lineUtf8) + 1; // LF-inclusive canonical wire bytes
	return { lineUtf8, wireBytes };
}

/**
 * Deterministically stubs an oversized non-user archive line to `<= 256 KiB` encoded
 * (RFC-010 §4.2.4 item 3).
 */
export function makeOversizedLineStub(
	pikaId: string,
	parentId: string | null,
	timestampIso: string,
	originalKind: string,
	originalWireBytes: number,
	previewSource: string,
): { lineUtf8: string; wireBytes: number } {
	const preview = sanitizeWellFormed(previewSource).slice(0, 512);
	const stubObj = {
		type: "custom",
		customType: "pika.oversized_entry_stub",
		id: pikaId,
		parentId,
		timestamp: timestampIso,
		data: {
			originalKind,
			originalWireBytes,
			preview,
		},
	};
	const result = makeLfFreeLine(stubObj);
	if (result.wireBytes <= MAX_STUB_BYTES) return result;
	const minimal = makeLfFreeLine({
		type: "custom",
		customType: "pika.oversized_entry_stub",
		id: pikaId,
		parentId,
		timestamp: timestampIso,
		data: { originalKind, originalWireBytes },
	});
	return minimal;
}

/**
 * Generates Line 0 (`session` header v3) and Line 1 (`pi-extensions.session-kind`)
 * for a new archive stream `(session_id, archive_epoch)`.
 */
export function buildSessionHeaderLines(sessionId: string, headerTimestamp: string): ProjectedLine[] {
	const line0 = makeLfFreeLine({
		type: "session",
		version: 3,
		id: sessionId,
		timestamp: headerTimestamp,
		cwd: "",
	});
	const line1 = makeLfFreeLine({
		type: "custom",
		customType: "pi-extensions.session-kind",
		id: "e_kind",
		parentId: null,
		timestamp: headerTimestamp,
		data: { kind: "conversation" },
	});
	return [
		{ ...line0, pikaEntryId: null },
		{ ...line1, pikaEntryId: "e_kind" },
	];
}

function extractTextFromUserContent(content: UserMessage["content"]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

function resolveMessageTimestampMs(msg: Message | undefined, observedAtMs: number | undefined, headerTimestampMs: number): number {
	const fromMsg =
		msg && typeof (msg as { timestamp?: unknown }).timestamp === "number" ? (msg as { timestamp: number }).timestamp : undefined;
	if (fromMsg !== undefined && Number.isFinite(fromMsg)) return fromMsg;
	if (observedAtMs !== undefined && Number.isFinite(observedAtMs)) return observedAtMs;
	return Number.isFinite(headerTimestampMs) ? headerTimestampMs : 0;
}

function normalizeAssistantUsage(usage: AssistantMessage["usage"] | undefined): AssistantMessage["usage"] {
	const input = Number(usage?.input ?? 0) || 0;
	const output = Number(usage?.output ?? 0) || 0;
	const cacheRead = Number(usage?.cacheRead ?? 0) || 0;
	const cacheWrite = Number(usage?.cacheWrite ?? 0) || 0;
	const totalTokens = Number(usage?.totalTokens ?? input + output + cacheRead + cacheWrite) || 0;
	const costIn = Number(usage?.cost?.input ?? 0) || 0;
	const costOut = Number(usage?.cost?.output ?? 0) || 0;
	const costCR = Number(usage?.cost?.cacheRead ?? 0) || 0;
	const costCW = Number(usage?.cost?.cacheWrite ?? 0) || 0;
	const costTotal = Number(usage?.cost?.total ?? costIn + costOut + costCR + costCW) || 0;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cost: {
			input: costIn,
			output: costOut,
			cacheRead: costCR,
			cacheWrite: costCW,
			total: costTotal,
		},
	};
}

/**
 * Projects a single committed `pi-durable` `EntryRecord` into 0..N canonical LF-free Pika v3
 * JSONL lines, updating `state` (parent chain + compaction-aware folded `pi.system`).
 */
export async function projectEntryRecord(
	entry: EntryRecord,
	state: ProjectorState,
	opts: {
		observedAtMs?: number;
		timingJson?: string | null;
		headerTimestampMs: number;
		defaultProvider?: string;
	},
): Promise<ProjectedLine[]> {
	const pikaId = `e_${entry.id}`;
	const parentId = state.lastProjectedPikaId;
	const firstMsg = entry.model?.[0];
	const baseTsMs = resolveMessageTimestampMs(firstMsg, opts.observedAtMs, opts.headerTimestampMs);
	const out: ProjectedLine[] = [];

	const emitChecked = (obj: unknown, isUser: boolean, rawPreview: string, entryIdForChain: string | null) => {
		let line = makeLfFreeLine(obj);
		if (!isUser && line.wireBytes > MAX_USER_WIRE_BYTES) {
			line = makeOversizedLineStub(pikaId, parentId, toIsoMs(baseTsMs), entry.kind, line.wireBytes, rawPreview);
		}
		out.push({ ...line, pikaEntryId: entryIdForChain });
		if (entryIdForChain !== null) {
			state.lastProjectedPikaId = entryIdForChain;
		}
	};

	if (entry.kind === "pi.assistant" && firstMsg && firstMsg.role === "assistant") {
		const assistantMsg = firstMsg as AssistantMessage & { durationMs?: number };
		const msgTs = Number.isFinite(assistantMsg.timestamp) ? assistantMsg.timestamp : baseTsMs;
		const durationMs =
			typeof assistantMsg.durationMs === "number" && Number.isFinite(assistantMsg.durationMs) ? Math.max(0, assistantMsg.durationMs) : 0;
		const outerTs = toIsoMs(msgTs + durationMs);
		const provider = assistantMsg.provider || opts.defaultProvider || "magpie";
		const projectedMsg = {
			...assistantMsg,
			provider,
			timestamp: msgTs,
			usage: normalizeAssistantUsage(assistantMsg.usage),
			stopReason: assistantMsg.stopReason,
		};
		emitChecked(
			{
				type: "message",
				id: pikaId,
				parentId,
				timestamp: outerTs,
				message: projectedMsg,
			},
			false,
			JSON.stringify(assistantMsg.content ?? ""),
			pikaId,
		);
		if (opts.timingJson) {
			try {
				const timing = JSON.parse(opts.timingJson) as Record<string, unknown>;
				emitChecked(
					{
						type: "custom",
						customType: "pi-extensions.timing",
						id: `${pikaId}_t`,
						parentId: state.lastProjectedPikaId,
						timestamp: outerTs,
						data: { targetEntryId: pikaId, ...timing },
					},
					false,
					opts.timingJson,
					`${pikaId}_t`,
				);
			} catch {
				// ignore malformed optional timing json
			}
		}
		return out;
	}

	if (entry.kind === "pi.user" && firstMsg && firstMsg.role === "user") {
		const userMsg = firstMsg as UserMessage;
		const tsIso = toIsoMs(baseTsMs);
		emitChecked(
			{
				type: "message",
				id: pikaId,
				parentId,
				timestamp: tsIso,
				message: {
					role: "user",
					content: userMsg.content,
					timestamp: baseTsMs,
				},
			},
			true,
			"",
			pikaId,
		);
		return out;
	}

	if (entry.kind === "pi.tool-result" && firstMsg && firstMsg.role === "toolResult") {
		const toolMsg = firstMsg as ToolResultMessage;
		const tsIso = toIsoMs(baseTsMs);
		emitChecked(
			{
				type: "message",
				id: pikaId,
				parentId,
				timestamp: tsIso,
				message: {
					...toolMsg,
					role: "toolResult",
					timestamp: baseTsMs,
				},
			},
			false,
			JSON.stringify(toolMsg.content ?? ""),
			pikaId,
		);
		return out;
	}

	if (entry.kind === "pi.system" && firstMsg && firstMsg.role === "system") {
		const sysMsg = firstMsg as SystemMessage & {
			sections?: Record<string, string | null>;
			toolsAdded?: Array<{ name: string; [k: string]: unknown }>;
			toolsRemoved?: Array<string | { name?: string }>;
		};
		const hasOmitEdit = Boolean(entry.edits?.some((e) => e.action === "omit"));
		if (state.resetAfterCompaction || hasOmitEdit) {
			state.foldedSystem = emptyFoldedSystem();
			// Opus P1-2: clear `lastSnapshotHash` on compaction/omit reset so the first `pi.system`
			// after compaction ALWAYS emits a fresh `pi-extensions.context-snapshot` even when prompt
			// sections and tools are unchanged.
			state.lastSnapshotHash = null;
			state.resetAfterCompaction = false;
		}
		if (sysMsg.sections) {
			for (const [k, v] of Object.entries(sysMsg.sections)) {
				if (v === null) {
					delete state.foldedSystem.sections[k];
				} else if (typeof v === "string") {
					state.foldedSystem.sections[k] = v;
				}
			}
		}
		if (Array.isArray(sysMsg.toolsRemoved)) {
			for (const removed of sysMsg.toolsRemoved) {
				// Opus P1-2: `@earendil-works/pi-ai` `planSystemEntry` emits `{ name }` objects in `toolsRemoved`
				// (while legacy fixtures may pass bare strings); support both.
				const name = typeof removed === "string" ? removed : typeof removed?.name === "string" ? removed.name : null;
				if (name) {
					delete state.foldedSystem.tools[name];
				}
			}
		}
		if (Array.isArray(sysMsg.toolsAdded)) {
			for (const tool of sysMsg.toolsAdded) {
				if (tool && typeof tool.name === "string") {
					state.foldedSystem.tools[tool.name] = tool;
				}
			}
		}
		const toolsList = Object.values(state.foldedSystem.tools);
		const snapshotPayload = {
			sections: { ...state.foldedSystem.sections },
			tools: toolsList,
		};
		const hash = await sha256Hex(JSON.stringify(sanitizeWellFormed(snapshotPayload)));
		if (hash !== state.lastSnapshotHash) {
			state.lastSnapshotHash = hash;
			const tsIso = toIsoMs(baseTsMs);
			emitChecked(
				{
					type: "custom",
					customType: "pi-extensions.context-snapshot",
					id: pikaId,
					parentId,
					timestamp: tsIso,
					data: {
						hash,
						sections: snapshotPayload.sections,
						tools: snapshotPayload.tools,
					},
				},
				false,
				JSON.stringify(snapshotPayload),
				pikaId,
			);
		}
		return out;
	}

	if (entry.kind === "pi.compaction") {
		state.resetAfterCompaction = true;
		const rawText = firstMsg && firstMsg.role === "user" ? extractTextFromUserContent((firstMsg as UserMessage).content) : "";
		const summary = stripCompactionSummaryWrapper(rawText);
		const tsIso = toIsoMs(baseTsMs);
		emitChecked(
			{
				type: "compaction",
				id: pikaId,
				parentId,
				timestamp: tsIso,
				summary,
				...(entry.head !== undefined ? { firstKeptEntryId: `e_${entry.head}` } : {}),
			},
			false,
			summary,
			pikaId,
		);
		return out;
	}

	if (entry.kind === "pika.language") {
		const content =
			typeof (entry.data as { content?: unknown } | undefined)?.content === "string"
				? (entry.data as { content: string }).content
				: firstMsg && firstMsg.role === "user"
					? extractTextFromUserContent((firstMsg as UserMessage).content)
					: "";
		const tsIso = toIsoMs(baseTsMs);
		emitChecked(
			{
				type: "custom_message",
				customType: "language",
				id: pikaId,
				parentId,
				timestamp: tsIso,
				content,
				display: false,
			},
			false,
			content,
			pikaId,
		);
		return out;
	}

	// Context-only `edits` entry (no model messages)
	if ((!entry.model || entry.model.length === 0) && entry.edits && entry.edits.length > 0) {
		const tsIso = toIsoMs(baseTsMs);
		emitChecked(
			{
				type: "context_edit",
				id: pikaId,
				parentId,
				timestamp: tsIso,
				edits: entry.edits,
			},
			false,
			JSON.stringify(entry.edits),
			pikaId,
		);
		return out;
	}

	// Fallback: custom or reset entry
	const tsIso = toIsoMs(baseTsMs);
	emitChecked(
		{
			type: "custom",
			customType: entry.kind,
			id: pikaId,
			parentId,
			timestamp: tsIso,
			data: entry.data ?? null,
		},
		false,
		JSON.stringify(entry.data ?? ""),
		pikaId,
	);
	return out;
}

export interface EntrySizeMeta {
	id: number;
	byte_len: number;
}

/**
 * Size-first SQLite page selection (`SELECT id, length(CAST(record AS BLOB)) ...`) so neither
 * `GET /messages` nor `#projectCommittedEntries` blindly loads `9 × 1.5 MiB` into the 128 MB
 * shared isolate (RFC-010 §4.2.2 item 5 & P1-06). Always selects at least 1 entry if available.
 */
export async function selectEntryIdsSizeFirst(
	db: SqliteDatabase,
	opts: {
		conversationId: number;
		order: "ascending" | "descending";
		afterId?: number;
		beforeId?: number;
		maxEntries: number;
		maxBytes?: number;
		probeLimit?: number;
	},
): Promise<{ ids: number[]; hasMore: boolean }> {
	const maxBytes = opts.maxBytes ?? MAX_PROJECTOR_SLICE_BYTES;
	const probeLimit = Math.max(opts.maxEntries + 1, opts.probeLimit ?? Math.min(201, opts.maxEntries + 16));
	const clauses = ["conversation_id = ?"];
	const params: Array<number | string | null> = [opts.conversationId];

	if (opts.afterId !== undefined) {
		clauses.push("id > ?");
		params.push(opts.afterId);
	}
	if (opts.beforeId !== undefined) {
		clauses.push("id < ?");
		params.push(opts.beforeId);
	}
	params.push(probeLimit);

	const dir = opts.order === "ascending" ? "ASC" : "DESC";
	const rows = await db.all<EntrySizeMeta>(
		`SELECT id, length(CAST(record AS BLOB)) AS byte_len FROM pi_entries WHERE ${clauses.join(" AND ")} ORDER BY id ${dir} LIMIT ?`,
		...params,
	);

	const ids: number[] = [];
	let accBytes = 0;
	for (const row of rows) {
		const rowBytes = Math.max(0, Number(row.byte_len) || 0);
		if (ids.length >= opts.maxEntries) {
			return { ids, hasMore: true };
		}
		if (ids.length > 0 && accBytes + rowBytes > maxBytes) {
			return { ids, hasMore: true };
		}
		ids.push(Number(row.id));
		accBytes += rowBytes;
	}
	return { ids, hasMore: false };
}
