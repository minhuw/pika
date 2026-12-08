/**
 * Shared JSONL session-file readers, branch traversal, oversized-entry stubbing, and
 * lightweight metadata scanners used by `agent.ts`, `agent-host.ts`, and `agent-telemetry.ts`.
 */
import { existsSync, readFileSync } from "node:fs";
import {
	LIMITS,
	sanitize,
	type AgentAttachEntry,
	type AgentKind,
	type OversizedSessionEntryStub,
	type SessionEntryRecord,
} from "@pika/protocol/protocol";

export const MAX_SESSION_JSONL_LINE_BYTES = 32 * 1024 * 1024;
export const ENTRY_PREVIEW_MAX_CHARS = 512;
export const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;

export interface SessionFileHeader {
	id: string;
	cwd?: string;
	parentSession?: string;
	timestamp?: string;
}

export interface ParsedSessionEntry {
	id: string;
	parentId: string | null;
	rawLine: string;
	byteLength: number;
	parsed?: SessionEntryRecord;
	stub?: OversizedSessionEntryStub;
}

export interface ParsedSessionLines {
	headerId?: string;
	entries: ParsedSessionEntry[];
	byId: Map<string, ParsedSessionEntry>;
}

export interface SessionLinkEdge {
	childId: string;
	childFile?: string;
}

export interface BranchModelInfo {
	provider?: string;
	model?: string;
	latestContextTokens?: number;
}

/**
 * Sanitizes a Pi `session_info` display name so it strictly satisfies `@pika/protocol`'s
 * `label(LIMITS.maxAgentName)` contract (no ANSI/control characters, collapsed single-line
 * whitespace, bounded to `LIMITS.maxAgentName` UTF-16 code units without splitting a surrogate pair).
 */
export function normalizeAgentSessionName(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = sanitize(raw).replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
	if (!cleaned) return undefined;
	if (cleaned.length <= LIMITS.maxAgentName) return cleaned;
	let cut = cleaned.slice(0, LIMITS.maxAgentName);
	const lastCode = cut.charCodeAt(cut.length - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
		cut = cut.slice(0, -1);
	}
	return cut.trim() || undefined;
}

export function previewText(rawLine: string): string {
	const cleaned = rawLine.replace(/\s+/g, " ").trim();
	return cleaned.length > ENTRY_PREVIEW_MAX_CHARS ? `${cleaned.slice(0, ENTRY_PREVIEW_MAX_CHARS)}…` : cleaned;
}

export function makeOversizedEntryStub(
	id: string,
	type: string,
	parentId: string | null,
	rawLine: string,
	byteLength: number,
): OversizedSessionEntryStub {
	return {
		id,
		type,
		parentId,
		oversized: true,
		byteLength,
		preview: previewText(rawLine),
	};
}

/**
 * Converts a persisted `SessionEntry` into a wire-safe `AgentAttachEntry`, replacing entries
 * exceeding `LIMITS.oversizedEntryThreshold` (256 KiB) with an `OversizedSessionEntryStub`
 * matching `readSessionEntriesFromFile()`.
 */
export function toWireSessionEntry<T extends { id: string; type: string; parentId?: string | null }>(
	entry: T,
): AgentAttachEntry {
	const raw = JSON.stringify(entry);
	const byteLength = Buffer.byteLength(raw, "utf8");
	if (byteLength > LIMITS.oversizedEntryThreshold) {
		return makeOversizedEntryStub(
			entry.id,
			entry.type,
			typeof entry.parentId === "string" ? entry.parentId : null,
			raw,
			byteLength,
		);
	}
	return entry as unknown as SessionEntryRecord;
}

/** Helper to read the header of a session JSONL file without opening/mutating it via SessionManager. */
export function readSessionFileHeader(filePath: string): SessionFileHeader | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		const content = readFileSync(filePath, "utf8");
		const nl = content.indexOf("\n");
		const firstLine = (nl >= 0 ? content.slice(0, nl) : content).trim();
		if (!firstLine) return undefined;
		const parsed = JSON.parse(firstLine) as Record<string, unknown>;
		if (parsed.type !== "session" || typeof parsed.id !== "string" || !parsed.id) return undefined;
		return {
			id: parsed.id,
			...(typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}),
			...(typeof parsed.parentSession === "string" ? { parentSession: parsed.parentSession } : {}),
			...(typeof parsed.timestamp === "string" ? { timestamp: parsed.timestamp } : {}),
		};
	} catch {
		return undefined;
	}
}

/** Fast substring-filtered JSONL scanner; ignores unreadable files and malformed lines. */
export function scanSessionJsonl(
	filePath: string,
	needle: string,
	visit: (parsed: Record<string, unknown>) => void,
): void {
	if (!existsSync(filePath)) return;
	try {
		const text = readFileSync(filePath, "utf8");
		if (!text.includes(needle)) return;
		for (const line of text.split("\n")) {
			if (!line.includes(needle)) continue;
			try {
				const parsed = JSON.parse(line) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					visit(parsed as Record<string, unknown>);
				}
			} catch {
				/* ignore malformed line */
			}
		}
	} catch {
		/* unreadable */
	}
}

/**
 * Reads the latest `session_info` display name from a JSONL session file, matching Pi's
 * `SessionManager.getSessionName()` (latest `session_info` wins; empty name clears the title).
 */
export function readSessionNameFromFile(filePath: string): string | undefined {
	let latest: string | undefined;
	scanSessionJsonl(filePath, '"session_info"', (parsed) => {
		if (parsed.type === "session_info") {
			latest = normalizeAgentSessionName(parsed.name);
		}
	});
	return latest;
}

export function readSessionNameFromParsedEntries(entries: readonly ParsedSessionEntry[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const parsed = entries[i]?.parsed as { type?: unknown; name?: unknown } | undefined;
		if (parsed?.type === "session_info") {
			return normalizeAgentSessionName(parsed.name);
		}
	}
	return undefined;
}

export function readSessionKindFromFile(filePath: string): AgentKind | undefined {
	let kind: AgentKind | undefined;
	scanSessionJsonl(filePath, "pi-extensions.session-kind", (parsed) => {
		const data = parsed.data as { kind?: unknown } | undefined;
		if (
			parsed.type === "custom" &&
			parsed.customType === "pi-extensions.session-kind" &&
			(data?.kind === "conversation" || data?.kind === "agent" || data?.kind === "bot")
		) {
			kind = data.kind;
		}
	});
	return kind;
}

/** Extracts `pi-extensions.session-link` child edges from a JSONL session file. */
export function readSessionLinksFromFile(filePath: string): SessionLinkEdge[] {
	const edges: SessionLinkEdge[] = [];
	scanSessionJsonl(filePath, "pi-extensions.session-link", (parsed) => {
		const data = parsed.data as Record<string, unknown> | undefined;
		if (parsed.type !== "custom" || parsed.customType !== "pi-extensions.session-link" || !data) return;
		const childId =
			typeof data.sessionId === "string"
				? data.sessionId
				: typeof data.childSessionId === "string"
					? data.childSessionId
					: undefined;
		if (!childId) return;
		const childFile = typeof data.sessionFile === "string" ? data.sessionFile : undefined;
		edges.push(childFile ? { childId, childFile } : { childId });
	});
	return edges;
}

/** Reads persisted branch swarm mode (`customType: "swarm"`), matching `orchestration/src/swarm/mode.ts` `active ?? base`. */
export function readPersistedSwarmModeFromBranch(branch: readonly ParsedSessionEntry[]): boolean {
	let pin: boolean | undefined;
	let active: boolean | undefined;
	for (const item of branch) {
		const parsed = item.parsed as
			| { type?: unknown; customType?: unknown; data?: { base?: unknown; active?: unknown } }
			| undefined;
		if (!parsed || parsed.type !== "custom" || parsed.customType !== "swarm" || !parsed.data || typeof parsed.data !== "object") {
			continue;
		}
		if (typeof parsed.data.base === "boolean") pin = parsed.data.base;
		else if (typeof parsed.data.active === "boolean") active = parsed.data.active;
	}
	return (active ?? pin) === true;
}

export function extractEntryMeta(
	rawLine: string,
	parsed?: Record<string, unknown>,
): { id: string; type: string; parentId: string | null } | undefined {
	if (parsed && typeof parsed.id === "string" && typeof parsed.type === "string") {
		return {
			id: parsed.id,
			type: parsed.type,
			parentId: typeof parsed.parentId === "string" ? parsed.parentId : null,
		};
	}
	const head = rawLine.slice(0, 4096);
	const tail = rawLine.length > 4096 ? rawLine.slice(-4096) : "";
	const matchField = (re: RegExp): RegExpExecArray | null => re.exec(head) ?? (tail ? re.exec(tail) : null);
	const idMatch = matchField(/"id"\s*:\s*"([^"]+)"/);
	const typeMatch = matchField(/"type"\s*:\s*"([^"]+)"/);
	if (!idMatch?.[1] || !typeMatch?.[1]) return undefined;
	const parentMatch = matchField(/"parentId"\s*:\s*(?:"([^"]+)"|null)/);
	return {
		id: idMatch[1],
		type: typeMatch[1],
		parentId: parentMatch?.[1] ?? null,
	};
}

/** Reads a JSONL session file, substituting oversized stubs for lines `> 256 KiB` (up to `32 MiB`). */
export function readSessionEntriesFromFile(filePath: string): ParsedSessionLines {
	const byId = new Map<string, ParsedSessionEntry>();
	const entries: ParsedSessionEntry[] = [];
	if (!existsSync(filePath)) return { entries, byId };
	const content = readFileSync(filePath, "utf8");
	let headerId: string | undefined;
	for (const rawLine of content.split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const byteLength = Buffer.byteLength(trimmed, "utf8");
		if (byteLength > MAX_SESSION_JSONL_LINE_BYTES) continue;
		if (byteLength > LIMITS.oversizedEntryThreshold) {
			const meta = extractEntryMeta(trimmed);
			if (!meta || meta.type === "session") {
				if (meta?.type === "session" && !headerId) headerId = meta.id;
				continue;
			}
			const stub = makeOversizedEntryStub(meta.id, meta.type, meta.parentId, trimmed, byteLength);
			const item: ParsedSessionEntry = { id: meta.id, parentId: meta.parentId, rawLine: trimmed, byteLength, stub };
			entries.push(item);
			byId.set(meta.id, item);
			continue;
		}
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (parsed.type === "session") {
			if (typeof parsed.id === "string") headerId = parsed.id;
			continue;
		}
		if (typeof parsed.id !== "string" || typeof parsed.type !== "string") continue;
		const parentId = typeof parsed.parentId === "string" ? parsed.parentId : null;
		const item: ParsedSessionEntry = {
			id: parsed.id,
			parentId,
			rawLine: trimmed,
			byteLength,
			parsed: parsed as SessionEntryRecord,
		};
		entries.push(item);
		byId.set(parsed.id, item);
	}
	return { ...(headerId ? { headerId } : {}), entries, byId };
}

export function buildBranchOrder(parsed: ParsedSessionLines, leafId: string | null): ParsedSessionEntry[] {
	if (parsed.entries.length === 0) return [];
	const targetLeaf = leafId && parsed.byId.has(leafId) ? leafId : parsed.entries.at(-1)!.id;
	const chain: ParsedSessionEntry[] = [];
	const seen = new Set<string>();
	let cur: string | null = targetLeaf;
	while (cur && !seen.has(cur)) {
		const item = parsed.byId.get(cur);
		if (!item) break;
		seen.add(cur);
		chain.push(item);
		cur = item.parentId;
	}
	chain.reverse();
	return chain.length > 0 ? chain : parsed.entries;
}

export function sliceUtf8Chunk(
	rawLine: string,
	offset: number,
	maxLength: number,
): { data: string; byteLength: number; eof: boolean } {
	const buf = Buffer.from(rawLine, "utf8");
	const total = buf.length;
	if (offset >= total) {
		return { data: "", byteLength: total, eof: true };
	}
	let end = Math.min(total, offset + maxLength);
	// Never split a multi-byte UTF-8 character across chunk boundaries unless the limit is < 4 bytes.
	if (end < total) {
		let adjusted = end;
		while (adjusted > offset && (buf[adjusted]! & 0xc0) === 0x80) {
			adjusted--;
		}
		if (adjusted > offset) end = adjusted;
	}
	const data = buf.subarray(offset, end).toString("utf8");
	return { data, byteLength: total, eof: end >= total };
}

function posInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * Walks persisted JSONL branch entries to detect the latest `(provider, model)` and post-compaction
 * `latestContextTokens` without waking a worker.
 */
export function detectBranchModelAndContext(
	entries: readonly unknown[],
	fallback: { provider?: string; model?: string } = {},
): BranchModelInfo {
	let provider = fallback.provider;
	let model = fallback.model;
	let latestCompactionIdx = -1;
	let latestContextTokens: number | undefined;

	for (let i = 0; i < entries.length; i++) {
		const raw = entries[i];
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as {
			type?: unknown;
			provider?: unknown;
			modelId?: unknown;
			message?: {
				role?: unknown;
				provider?: unknown;
				model?: unknown;
				stopReason?: unknown;
				usage?: { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown; output?: unknown; totalTokens?: unknown };
			};
		};
		if (entry.type === "model_change") {
			if (typeof entry.provider === "string" && entry.provider) provider = entry.provider;
			if (typeof entry.modelId === "string" && entry.modelId) model = entry.modelId;
		} else if (entry.type === "compaction") {
			latestCompactionIdx = i;
			latestContextTokens = undefined;
		} else if (entry.type === "message" && entry.message?.role === "assistant") {
			const msg = entry.message;
			if (typeof msg.provider === "string" && msg.provider) provider = msg.provider;
			if (typeof msg.model === "string" && msg.model) model = msg.model;
			if (i > latestCompactionIdx && msg.stopReason !== "aborted" && msg.stopReason !== "error" && msg.usage) {
				const u = msg.usage;
				const sum = posInt(u.input) + posInt(u.cacheRead) + posInt(u.cacheWrite) + posInt(u.output);
				const total = Math.max(posInt(u.totalTokens), sum);
				if (total > 0) latestContextTokens = total;
			}
		}
	}

	return {
		...(provider ? { provider } : {}),
		...(model ? { model } : {}),
		...(latestContextTokens !== undefined ? { latestContextTokens } : {}),
	};
}
