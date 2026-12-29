/**
 * Shared JSONL session-file readers, branch traversal, oversized-entry stubbing, and
 * lightweight metadata scanners used by `agent.ts`, `agent-host.ts`, and `agent-telemetry.ts`.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, type BigIntStats } from "node:fs";
import { open as openAsync, stat as statAsync } from "node:fs/promises";
import {
	LIMITS,
	sanitize,
	utf8Length,
	type AgentAttachEntry,
	type AgentKind,
	type OversizedSessionEntryStub,
	type SessionEntryRecord,
} from "@pika/protocol/protocol";

export const MAX_SESSION_JSONL_LINE_BYTES = 32 * 1024 * 1024;
export const ENTRY_PREVIEW_MAX_CHARS = 512;
export const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const HEADER_INITIAL_CHUNK_BYTES = 8 * 1024;
const HEADER_MAX_CHUNK_BYTES = 64 * 1024;
const INDEX_READ_CHUNK_BYTES = 128 * 1024;
const SLICE_CONTIGUOUS_READ_CAP = 2 * 1024 * 1024;
const SESSION_INDEX_CACHE_MAX = 64;
const OVERSIZED_EDGE_CAPTURE_BYTES = 4096;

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

export interface IndexedSessionEntry {
	id: string;
	type: string;
	parentId: string | null;
	byteOffset: number;
	byteLength: number;
	oversized: boolean;
	stub?: OversizedSessionEntryStub;
	messageRole?: string;
	swarmBase?: boolean;
	swarmActive?: boolean;
}

export interface SessionFileIndex {
	filePath: string;
	mtimeMs: number;
	mtimeNs: bigint;
	ctimeNs: bigint;
	ino: bigint;
	size: number;
	headerId?: string;
	parentSession?: string;
	sessionName?: string | null;
	kind?: AgentKind;
	links: SessionLinkEdge[];
	entries: IndexedSessionEntry[];
	byId: Map<string, IndexedSessionEntry>;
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

function decodedBase64Bytes(base64: string): number {
	const trimmed = base64.trim();
	if (trimmed.length === 0) return 0;
	const pad = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((trimmed.length * 3) / 4) - pad);
}

/**
 * Compacts an oversized user `message` entry by replacing only large inline base64 `image`
 * payloads with additive `{ type: "image", mimeType, name?, omitted: true, byteLength }` stubs
 * until the serialized entry fits within `maxBytes` (`<= 256 KiB`). All user text blocks remain
 * intact. Returns `undefined` if the entry is not a user message with inline images or still
 * exceeds `maxBytes` after stripping all image payloads.
 */
export function compactOversizedImageMessage(
	entry: unknown,
	maxBytes: number = LIMITS.oversizedEntryThreshold,
): SessionEntryRecord | undefined {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const rec = entry as Record<string, unknown>;
	if (rec.type !== "message" || typeof rec.id !== "string") return undefined;
	const msg = rec.message;
	if (!msg || typeof msg !== "object" || Array.isArray(msg)) return undefined;
	const msgRec = msg as Record<string, unknown>;
	if (msgRec.role !== "user" || !Array.isArray(msgRec.content)) return undefined;

	const content = msgRec.content as unknown[];
	const imageCandidates: Array<{ index: number; dataLen: number }> = [];
	for (let i = 0; i < content.length; i++) {
		const block = content[i];
		if (!block || typeof block !== "object" || Array.isArray(block)) continue;
		const b = block as Record<string, unknown>;
		if (b.type === "image" && typeof b.data === "string" && b.data.length > 0) {
			imageCandidates.push({ index: i, dataLen: b.data.length });
		}
	}
	if (imageCandidates.length === 0) return undefined;

	// Strip the largest inline image payloads first so small sibling images stay inline when room permits.
	imageCandidates.sort((a, b) => b.dataLen - a.dataLen);
	const nextContent = content.slice();
	for (const { index } of imageCandidates) {
		const orig = nextContent[index] as Record<string, unknown>;
		const rawName =
			typeof orig.name === "string"
				? orig.name
				: typeof orig.fileName === "string"
					? orig.fileName
					: typeof orig.filename === "string"
						? orig.filename
						: undefined;
		const stub: Record<string, unknown> = {
			type: "image",
			...(typeof orig.mimeType === "string" && orig.mimeType.trim() ? { mimeType: orig.mimeType } : {}),
			...(rawName && rawName.trim() ? { name: rawName.trim() } : {}),
			omitted: true,
			byteLength: decodedBase64Bytes(orig.data as string),
		};
		nextContent[index] = stub;
		const candidate: Record<string, unknown> = {
			...rec,
			message: {
				...msgRec,
				content: nextContent,
			},
		};
		if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxBytes) {
			return candidate as SessionEntryRecord;
		}
	}
	return undefined;
}

const MAX_COMPACTABLE_USER_IMAGE_LINE_BYTES = 16 * 1024 * 1024;

const isCompactableOversizedUserItem = (item: IndexedSessionEntry): boolean =>
	item.oversized && item.type === "message" && item.messageRole === "user" && item.byteLength <= MAX_COMPACTABLE_USER_IMAGE_LINE_BYTES;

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
 * exceeding `LIMITS.oversizedEntryThreshold` (256 KiB) with a compacted user-image record when
 * possible, or an `OversizedSessionEntryStub` matching `readSessionEntriesFromFile()`.
 */
export function toWireSessionEntry<T extends { id: string; type: string; parentId?: string | null }>(
	entry: T,
): AgentAttachEntry {
	const raw = JSON.stringify(entry);
	const byteLength = Buffer.byteLength(raw, "utf8");
	if (byteLength > LIMITS.oversizedEntryThreshold) {
		const compacted = compactOversizedImageMessage(entry);
		if (compacted) return compacted;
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

function parseSessionHeaderLine(firstLine: string): SessionFileHeader | undefined {
	const trimmed = firstLine.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = JSON.parse(trimmed) as Record<string, unknown>;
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

/** Helper to read the header of a session JSONL file by reading only its first 8 KiB chunk (never full-file read). */
export function readSessionFileHeader(filePath: string): SessionFileHeader | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		let buf = Buffer.allocUnsafe(HEADER_INITIAL_CHUNK_BYTES);
		let totalRead = 0;
		for (;;) {
			const bytesRead = readSync(fd, buf, totalRead, buf.length - totalRead, totalRead);
			if (bytesRead <= 0) break;
			totalRead += bytesRead;
			const nl = buf.subarray(0, totalRead).indexOf(0x0a);
			if (nl >= 0) {
				return parseSessionHeaderLine(buf.subarray(0, nl).toString("utf8"));
			}
			if (totalRead >= HEADER_MAX_CHUNK_BYTES) break;
			if (totalRead === buf.length) {
				const next = Buffer.allocUnsafe(Math.min(buf.length * 2, HEADER_MAX_CHUNK_BYTES));
				buf.copy(next, 0, 0, totalRead);
				buf = next;
			}
		}
		return totalRead > 0 ? parseSessionHeaderLine(buf.subarray(0, totalRead).toString("utf8")) : undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore */
			}
		}
	}
}

/** Async header reader that reads only the first 8 KiB chunk (growing up to 64 KiB if needed). */
export async function readSessionFileHeaderAsync(filePath: string): Promise<SessionFileHeader | undefined> {
	let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
	try {
		handle = await openAsync(filePath, "r");
		let buf = Buffer.allocUnsafe(HEADER_INITIAL_CHUNK_BYTES);
		let totalRead = 0;
		for (;;) {
			const { bytesRead } = await handle.read(buf, totalRead, buf.length - totalRead, totalRead);
			if (bytesRead <= 0) break;
			totalRead += bytesRead;
			const nl = buf.subarray(0, totalRead).indexOf(0x0a);
			if (nl >= 0) {
				return parseSessionHeaderLine(buf.subarray(0, nl).toString("utf8"));
			}
			if (totalRead >= HEADER_MAX_CHUNK_BYTES) break;
			if (totalRead === buf.length) {
				const next = Buffer.allocUnsafe(Math.min(buf.length * 2, HEADER_MAX_CHUNK_BYTES));
				buf.copy(next, 0, 0, totalRead);
				buf = next;
			}
		}
		return totalRead > 0 ? parseSessionHeaderLine(buf.subarray(0, totalRead).toString("utf8")) : undefined;
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => {});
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
			(data?.kind === "conversation" || data?.kind === "agent")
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
		const childId = typeof data.sessionId === "string" ? data.sessionId : undefined;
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
			if (
				meta.type === "message" &&
				byteLength <= MAX_COMPACTABLE_USER_IMAGE_LINE_BYTES &&
				/"role"\s*:\s*"user"/.test(trimmed.slice(0, OVERSIZED_EDGE_CAPTURE_BYTES) + trimmed.slice(-OVERSIZED_EDGE_CAPTURE_BYTES))
			) {
				try {
					const compacted = compactOversizedImageMessage(JSON.parse(trimmed));
					if (compacted) {
						const item: ParsedSessionEntry = { id: meta.id, parentId: meta.parentId, rawLine: trimmed, byteLength, parsed: compacted };
						entries.push(item);
						byId.set(meta.id, item);
						continue;
					}
				} catch {
					/* fall through to oversized stub */
				}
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

// ---------------------------------------------------------------------------------------------------------------
// Lightweight cached byte-offset JSONL index & async range-read helpers

const sessionIndexCache = new Map<string, SessionFileIndex>();

export function invalidateSessionFileIndex(filePath: string): void {
	sessionIndexCache.delete(filePath);
}

function cacheSessionFileIndex(index: SessionFileIndex): void {
	sessionIndexCache.delete(index.filePath);
	sessionIndexCache.set(index.filePath, index);
	while (sessionIndexCache.size > SESSION_INDEX_CACHE_MAX) {
		const oldest = sessionIndexCache.keys().next().value;
		if (oldest === undefined) break;
		sessionIndexCache.delete(oldest);
	}
}

function extractEntryMetaFromEdgeStrings(
	head: string,
	tail: string,
): { id: string; type: string; parentId: string | null } | undefined {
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

function isAsciiWs(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

class LineAccumulator {
	startOffset = 0;
	rawLength = 0;
	leadTrimmed = 0;
	trailWsCount = 0;
	leadingDone = false;
	oversized = false;
	chunks: Buffer[] = [];
	headChunks: Buffer[] = [];
	headBytes = 0;
	tailBuf = Buffer.alloc(0);

	reset(offset: number): void {
		this.startOffset = offset;
		this.rawLength = 0;
		this.leadTrimmed = 0;
		this.trailWsCount = 0;
		this.leadingDone = false;
		this.oversized = false;
		this.chunks = [];
		this.headChunks = [];
		this.headBytes = 0;
		this.tailBuf = Buffer.alloc(0);
	}

	append(slice: Buffer): void {
		if (slice.length === 0) return;
		let start = 0;
		if (!this.leadingDone) {
			while (start < slice.length && isAsciiWs(slice[start]!)) {
				start++;
			}
			this.leadTrimmed += start;
			if (start < slice.length) {
				this.leadingDone = true;
			} else {
				this.rawLength += slice.length;
				return;
			}
		}
		const effective = start > 0 ? slice.subarray(start) : slice;
		this.rawLength += slice.length;

		// Track trailing ASCII whitespace across chunk boundaries
		let nonWsEnd = effective.length;
		while (nonWsEnd > 0 && isAsciiWs(effective[nonWsEnd - 1]!)) {
			nonWsEnd--;
		}
		if (nonWsEnd === 0) {
			this.trailWsCount += effective.length;
		} else {
			this.trailWsCount = effective.length - nonWsEnd;
		}

		const contentBytesSoFar = this.rawLength - this.leadTrimmed - this.trailWsCount;
		if (!this.oversized && contentBytesSoFar > LIMITS.oversizedEntryThreshold) {
			// Transition to bounded head/tail capture mode so multi-MB lines never buffer whole payload in memory.
			const prev = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
			this.chunks = [];
			this.oversized = true;
			const headTake = prev.subarray(0, Math.min(prev.length, OVERSIZED_EDGE_CAPTURE_BYTES));
			this.headChunks = headTake.length > 0 ? [Buffer.from(headTake)] : [];
			this.headBytes = headTake.length;
			const tailStart = Math.max(0, prev.length - OVERSIZED_EDGE_CAPTURE_BYTES);
			this.tailBuf = Buffer.from(prev.subarray(tailStart));
		}

		if (this.oversized) {
			if (this.headBytes < OVERSIZED_EDGE_CAPTURE_BYTES) {
				const need = Math.min(effective.length, OVERSIZED_EDGE_CAPTURE_BYTES - this.headBytes);
				this.headChunks.push(Buffer.from(effective.subarray(0, need)));
				this.headBytes += need;
			}
			if (effective.length >= OVERSIZED_EDGE_CAPTURE_BYTES) {
				this.tailBuf = Buffer.from(effective.subarray(effective.length - OVERSIZED_EDGE_CAPTURE_BYTES));
			} else {
				const combined = Buffer.concat([this.tailBuf, effective]);
				this.tailBuf =
					combined.length > OVERSIZED_EDGE_CAPTURE_BYTES
						? Buffer.from(combined.subarray(combined.length - OVERSIZED_EDGE_CAPTURE_BYTES))
						: combined;
			}
		} else {
			this.chunks.push(Buffer.from(effective));
		}
	}

	trimmedSpan(): { byteOffset: number; byteLength: number } | undefined {
		if (!this.leadingDone) return undefined;
		const byteLength = this.rawLength - this.leadTrimmed - this.trailWsCount;
		if (byteLength <= 0) return undefined;
		return { byteOffset: this.startOffset + this.leadTrimmed, byteLength };
	}

	materializeSmallLine(byteLength: number): string {
		const raw = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
		return raw.subarray(0, byteLength).toString("utf8");
	}

	materializeOversizedEdges(): { head: string; tail: string } {
		const head = (this.headChunks.length === 1 ? this.headChunks[0]! : Buffer.concat(this.headChunks)).toString("utf8");
		const tail = this.tailBuf.toString("utf8").trimEnd();
		return { head, tail };
	}
}

/**
 * Builds or returns a cached lightweight byte-offset index for a JSONL session file keyed by
 * `(filePath, mtimeNs, ctimeNs, ino, size)`. Never retains full line text in memory and scans in 128 KiB chunks.
 */
export async function readSessionFileIndexAsync(filePath: string): Promise<SessionFileIndex> {
	let st: BigIntStats;
	try {
		st = await statAsync(filePath, { bigint: true });
	} catch {
		sessionIndexCache.delete(filePath);
		return {
			filePath,
			mtimeMs: 0,
			mtimeNs: 0n,
			ctimeNs: 0n,
			ino: 0n,
			size: 0,
			links: [],
			entries: [],
			byId: new Map(),
		};
	}
	const sizeNum = Number(st.size);
	const mtimeMsNum = Number(st.mtimeMs);
	const cached = sessionIndexCache.get(filePath);
	if (
		cached &&
		cached.mtimeNs === st.mtimeNs &&
		cached.ctimeNs === st.ctimeNs &&
		cached.ino === st.ino &&
		cached.size === sizeNum
	) {
		cacheSessionFileIndex(cached);
		return cached;
	}

	const entries: IndexedSessionEntry[] = [];
	const byId = new Map<string, IndexedSessionEntry>();
	const links: SessionLinkEdge[] = [];
	let headerId: string | undefined;
	let parentSession: string | undefined;
	let sessionName: string | null | undefined;
	let kind: AgentKind | undefined;

	const finalizeLine = (acc: LineAccumulator): void => {
		const span = acc.trimmedSpan();
		if (!span || span.byteLength > MAX_SESSION_JSONL_LINE_BYTES) return;
		if (acc.oversized || span.byteLength > LIMITS.oversizedEntryThreshold) {
			const { head, tail } = acc.oversized
				? acc.materializeOversizedEdges()
				: (() => {
						const full = acc.materializeSmallLine(span.byteLength);
						return {
							head: full.slice(0, OVERSIZED_EDGE_CAPTURE_BYTES),
							tail: full.length > OVERSIZED_EDGE_CAPTURE_BYTES ? full.slice(-OVERSIZED_EDGE_CAPTURE_BYTES) : "",
						};
					})();
			const meta = extractEntryMetaFromEdgeStrings(head, tail);
			if (!meta || meta.type === "session") {
				if (meta?.type === "session" && !headerId) headerId = meta.id;
				return;
			}
			const stub = makeOversizedEntryStub(meta.id, meta.type, meta.parentId, head, span.byteLength);
			const isUserMessage = meta.type === "message" && (/"role"\s*:\s*"user"/.test(head) || /"role"\s*:\s*"user"/.test(tail));
			const item: IndexedSessionEntry = {
				id: meta.id,
				type: meta.type,
				parentId: meta.parentId,
				...(isUserMessage ? { messageRole: "user" } : {}),
				byteOffset: span.byteOffset,
				byteLength: span.byteLength,
				oversized: true,
				stub,
			};
			entries.push(item);
			byId.set(meta.id, item);
			return;
		}
		const lineText = acc.materializeSmallLine(span.byteLength);
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(lineText) as Record<string, unknown>;
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		if (parsed.type === "session") {
			if (typeof parsed.id === "string" && parsed.id) headerId = parsed.id;
			if (typeof parsed.parentSession === "string" && parsed.parentSession) parentSession = parsed.parentSession;
			return;
		}
		if (parsed.type === "session_info") {
			sessionName = normalizeAgentSessionName(parsed.name) ?? null;
		}
		if (parsed.type === "custom" && parsed.customType === "pi-extensions.session-kind") {
			const data = parsed.data as { kind?: unknown } | undefined;
			if (data?.kind === "conversation" || data?.kind === "agent") {
				kind = data.kind;
			}
		}
		if (parsed.type === "custom" && parsed.customType === "pi-extensions.session-link") {
			const data = parsed.data as Record<string, unknown> | undefined;
			const childId = typeof data?.sessionId === "string" ? data.sessionId : undefined;
			if (childId) {
				const childFile = typeof data?.sessionFile === "string" ? data.sessionFile : undefined;
				links.push(childFile ? { childId, childFile } : { childId });
			}
		}
		if (typeof parsed.id !== "string" || typeof parsed.type !== "string") return;
		const parentId = typeof parsed.parentId === "string" ? parsed.parentId : null;
		const msg = parsed.type === "message" ? (parsed.message as { role?: unknown } | undefined) : undefined;
		const messageRole = typeof msg?.role === "string" ? msg.role : undefined;
		let swarmBase: boolean | undefined;
		let swarmActive: boolean | undefined;
		if (parsed.type === "custom" && parsed.customType === "swarm" && parsed.data && typeof parsed.data === "object") {
			const d = parsed.data as { base?: unknown; active?: unknown };
			if (typeof d.base === "boolean") swarmBase = d.base;
			else if (typeof d.active === "boolean") swarmActive = d.active;
		}
		const item: IndexedSessionEntry = {
			id: parsed.id,
			type: parsed.type,
			parentId,
			byteOffset: span.byteOffset,
			byteLength: span.byteLength,
			oversized: false,
			...(messageRole ? { messageRole } : {}),
			...(swarmBase !== undefined ? { swarmBase } : {}),
			...(swarmActive !== undefined ? { swarmActive } : {}),
		};
		entries.push(item);
		byId.set(parsed.id, item);
	};

	let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
	try {
		handle = await openAsync(filePath, "r");
		const chunkBuf = Buffer.allocUnsafe(INDEX_READ_CHUNK_BYTES);
		const acc = new LineAccumulator();
		acc.reset(0);
		let filePos = 0;
		for (;;) {
			const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, filePos);
			if (bytesRead <= 0) break;
			const chunk = chunkBuf.subarray(0, bytesRead);
			let pos = 0;
			for (;;) {
				const nl = chunk.indexOf(0x0a, pos);
				if (nl === -1) {
					if (pos < bytesRead) acc.append(chunk.subarray(pos, bytesRead));
					break;
				}
				if (nl > pos) acc.append(chunk.subarray(pos, nl));
				finalizeLine(acc);
				pos = nl + 1;
				acc.reset(filePos + pos);
			}
			filePos += bytesRead;
		}
		finalizeLine(acc);
	} catch {
		return {
			filePath,
			mtimeMs: mtimeMsNum,
			mtimeNs: st.mtimeNs,
			ctimeNs: st.ctimeNs,
			ino: st.ino,
			size: sizeNum,
			links: [],
			entries: [],
			byId: new Map(),
		};
	} finally {
		await handle?.close().catch(() => {});
	}

	const index: SessionFileIndex = {
		filePath,
		mtimeMs: mtimeMsNum,
		mtimeNs: st.mtimeNs,
		ctimeNs: st.ctimeNs,
		ino: st.ino,
		size: sizeNum,
		...(headerId ? { headerId } : {}),
		...(parentSession ? { parentSession } : {}),
		...(sessionName !== undefined ? { sessionName } : {}),
		...(kind ? { kind } : {}),
		links,
		entries,
		byId,
	};
	cacheSessionFileIndex(index);
	return index;
}

export function buildIndexedBranchOrder(index: SessionFileIndex, leafId: string | null): IndexedSessionEntry[] {
	if (index.entries.length === 0) return [];
	const targetLeaf = leafId && index.byId.has(leafId) ? leafId : index.entries.at(-1)!.id;
	const chain: IndexedSessionEntry[] = [];
	const seen = new Set<string>();
	let cur: string | null = targetLeaf;
	while (cur && !seen.has(cur)) {
		const item = index.byId.get(cur);
		if (!item) break;
		seen.add(cur);
		chain.push(item);
		cur = item.parentId;
	}
	chain.reverse();
	return chain.length > 0 ? chain : index.entries;
}

export function readPersistedSwarmModeFromIndexedBranch(branch: readonly IndexedSessionEntry[]): boolean {
	let pin: boolean | undefined;
	let active: boolean | undefined;
	for (const item of branch) {
		if (typeof item.swarmBase === "boolean") pin = item.swarmBase;
		else if (typeof item.swarmActive === "boolean") active = item.swarmActive;
	}
	return (active ?? pin) === true;
}

function alignUtf8Cut(buf: Buffer, cut: number, filled: number, remaining: number): number {
	let end = Math.min(cut, filled);
	if (end < remaining && end < filled) {
		let adjusted = end;
		while (adjusted > 0 && (buf[adjusted]! & 0xc0) === 0x80) {
			adjusted--;
		}
		if (adjusted > 0) end = adjusted;
	}
	return end;
}

function jsonEscapedByteCost(byte: number): number {
	if (byte < 0x20) {
		return byte === 0x08 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d ? 2 : 6;
	}
	return byte === 0x22 || byte === 0x5c ? 2 : 1;
}

/**
 * Reads a paginated slice of branch entries using the cached byte-offset index and targeted async
 * range reads — never reads the entire session file into memory.
 */
export async function readSessionBranchSliceAsync(
	filePath: string,
	leafId: string | null,
	options: { limit: number; beforeEntryId?: string; afterEntryId?: string; maxEntriesBytes?: number },
): Promise<{
	index: SessionFileIndex;
	branch: IndexedSessionEntry[];
	entries: AgentAttachEntry[];
	hasMoreBefore: boolean;
	resync: boolean;
}> {
	const index = await readSessionFileIndexAsync(filePath);
	const branch = buildIndexedBranchOrder(index, leafId ?? null);
	let candidate: IndexedSessionEntry[];
	let candidateStartIdx = 0;
	let hasMoreBefore = false;
	let resync = false;
	let isDeltaAfter = false;

	if (options.beforeEntryId !== undefined) {
		const idx = branch.findIndex((item) => item.id === options.beforeEntryId);
		if (idx < 0) {
			return { index, branch, entries: [], hasMoreBefore: false, resync: false };
		}
		candidateStartIdx = Math.max(0, idx - options.limit);
		candidate = branch.slice(candidateStartIdx, idx);
		hasMoreBefore = candidateStartIdx > 0;
	} else if (options.afterEntryId !== undefined) {
		const idx = branch.findIndex((item) => item.id === options.afterEntryId);
		if (idx >= 0) {
			candidateStartIdx = idx + 1;
			candidate = branch.slice(candidateStartIdx);
			hasMoreBefore = false;
			resync = false;
			isDeltaAfter = true;
		} else {
			resync = true;
			candidateStartIdx = Math.max(0, branch.length - options.limit);
			candidate = branch.slice(candidateStartIdx);
			hasMoreBefore = candidateStartIdx > 0;
		}
	} else {
		candidateStartIdx = Math.max(0, branch.length - options.limit);
		candidate = branch.slice(candidateStartIdx);
		hasMoreBefore = candidateStartIdx > 0;
	}

	if (candidate.length === 0) {
		return { index, branch, entries: [], hasMoreBefore, resync };
	}

	const maxEntriesBytes = options.maxEntriesBytes !== undefined ? Math.max(0, Math.floor(options.maxEntriesBytes)) : undefined;

	// Fast path when all entries in `candidate` are already non-compactable oversized stubs in memory.
	if (candidate.every((item) => item.oversized && !isCompactableOversizedUserItem(item))) {
		if (maxEntriesBytes === undefined) {
			return {
				index,
				branch,
				entries: candidate.map((item) => item.stub!).filter(Boolean),
				hasMoreBefore,
				resync,
			};
		}
		const selectedReversed: AgentAttachEntry[] = [];
		let usedBytes = 0;
		let budgetHit = false;
		for (let i = candidate.length - 1; i >= 0; i--) {
			const stub = candidate[i]!.stub;
			if (!stub) continue;
			const entryBytes = utf8Length(JSON.stringify(stub));
			const sep = selectedReversed.length > 0 ? 1 : 0;
			if (usedBytes + sep + entryBytes > maxEntriesBytes) {
				budgetHit = true;
				break;
			}
			usedBytes += sep + entryBytes;
			selectedReversed.push(stub);
		}
		const entries = selectedReversed.reverse();
		if (budgetHit) {
			const firstIncludedBranchIdx = candidateStartIdx + (candidate.length - entries.length);
			hasMoreBefore = firstIncludedBranchIdx > 0;
			if (isDeltaAfter) resync = true;
		}
		return { index, branch, entries, hasMoreBefore, resync };
	}

	let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
	try {
		handle = await openAsync(filePath, "r");

		const readEntryText = async (
			item: IndexedSessionEntry,
			spanBuf: Buffer | undefined,
			spanMinOff: number,
			spanMaxEnd: number,
		): Promise<string> => {
			if (spanBuf && item.byteOffset >= spanMinOff && item.byteOffset + item.byteLength <= spanMaxEnd) {
				const relStart = item.byteOffset - spanMinOff;
				return spanBuf.subarray(relStart, relStart + item.byteLength).toString("utf8");
			}
			const buf = Buffer.allocUnsafe(item.byteLength);
			let filled = 0;
			while (filled < item.byteLength) {
				const { bytesRead } = await handle!.read(buf, filled, item.byteLength - filled, item.byteOffset + filled);
				if (bytesRead <= 0) break;
				filled += bytesRead;
			}
			return buf.subarray(0, filled).toString("utf8");
		};

		if (maxEntriesBytes === undefined) {
			const needRead = candidate.filter((item) => !item.oversized);
			const minOff = needRead.length > 0 ? Math.min(...needRead.map((item) => item.byteOffset)) : 0;
			const maxEnd = needRead.length > 0 ? Math.max(...needRead.map((item) => item.byteOffset + item.byteLength)) : 0;
			const spanBytes = maxEnd - minOff;
			let spanBuf: Buffer | undefined;
			if (needRead.length > 1 && spanBytes <= SLICE_CONTIGUOUS_READ_CAP) {
				spanBuf = Buffer.allocUnsafe(spanBytes);
				let filled = 0;
				while (filled < spanBytes) {
					const { bytesRead } = await handle.read(spanBuf, filled, spanBytes - filled, minOff + filled);
					if (bytesRead <= 0) break;
					filled += bytesRead;
				}
				if (filled < spanBytes) spanBuf = undefined;
			}
			const entries: AgentAttachEntry[] = [];
			for (const item of candidate) {
				if (item.oversized && item.stub) {
					if (isCompactableOversizedUserItem(item)) {
						try {
							const text = await readEntryText(item, undefined, 0, 0);
							const compacted = compactOversizedImageMessage(JSON.parse(text));
							if (compacted) {
								entries.push(compacted);
								continue;
							}
						} catch {
							/* fall back to stub */
						}
					}
					entries.push(item.stub);
					continue;
				}
				const text = await readEntryText(item, spanBuf, minOff, maxEnd);
				try {
					entries.push(JSON.parse(text) as SessionEntryRecord);
				} catch {
					entries.push(makeOversizedEntryStub(item.id, item.type, item.parentId, text, item.byteLength));
				}
			}
			return { index, branch, entries, hasMoreBefore, resync };
		}

		// Byte-budgeted mode: coalesce only a bounded tail window (<= 2 MiB and <= 2x budget raw)
		// so huge delta tails never read megabytes of history that cannot fit.
		const coalesceRawCap = Math.min(SLICE_CONTIGUOUS_READ_CAP, Math.max(maxEntriesBytes * 2, 256 * 1024));
		let tailMinOff = Number.POSITIVE_INFINITY;
		let tailMaxEnd = 0;
		let tailCount = 0;
		let tailRawSum = 0;
		for (let i = candidate.length - 1; i >= 0; i--) {
			const item = candidate[i]!;
			if (item.oversized) continue;
			const nextMin = Math.min(tailMinOff, item.byteOffset);
			const nextMax = Math.max(tailMaxEnd, item.byteOffset + item.byteLength);
			if (tailCount > 0 && (nextMax - nextMin > SLICE_CONTIGUOUS_READ_CAP || tailRawSum + item.byteLength > coalesceRawCap)) {
				break;
			}
			tailMinOff = nextMin;
			tailMaxEnd = nextMax;
			tailRawSum += item.byteLength;
			tailCount++;
		}
		let spanBuf: Buffer | undefined;
		if (tailCount > 1 && tailMaxEnd > tailMinOff && tailMaxEnd - tailMinOff <= SLICE_CONTIGUOUS_READ_CAP) {
			const spanBytes = tailMaxEnd - tailMinOff;
			spanBuf = Buffer.allocUnsafe(spanBytes);
			let filled = 0;
			while (filled < spanBytes) {
				const { bytesRead } = await handle.read(spanBuf, filled, spanBytes - filled, tailMinOff + filled);
				if (bytesRead <= 0) break;
				filled += bytesRead;
			}
			if (filled < spanBytes) spanBuf = undefined;
		}

		const selectedReversed: AgentAttachEntry[] = [];
		let usedBytes = 0;
		let budgetHit = false;
		for (let i = candidate.length - 1; i >= 0; i--) {
			const item = candidate[i]!;
			let entry: AgentAttachEntry;
			let rawText: string | undefined;
			if (item.oversized && item.stub) {
				let compacted: SessionEntryRecord | undefined;
				if (isCompactableOversizedUserItem(item)) {
					try {
						const fullText = await readEntryText(item, undefined, 0, 0);
						compacted = compactOversizedImageMessage(JSON.parse(fullText));
					} catch {
						/* fall back to stub */
					}
				}
				entry = compacted ?? item.stub;
			} else {
				rawText = await readEntryText(item, spanBuf, tailMinOff, tailMaxEnd);
				try {
					entry = JSON.parse(rawText) as SessionEntryRecord;
				} catch {
					entry = makeOversizedEntryStub(item.id, item.type, item.parentId, rawText, item.byteLength);
				}
			}
			const entryBytes = utf8Length(JSON.stringify(entry));
			const sep = selectedReversed.length > 0 ? 1 : 0;
			if (usedBytes + sep + entryBytes > maxEntriesBytes) {
				if (selectedReversed.length === 0 && !item.oversized) {
					const stub = makeOversizedEntryStub(
						item.id,
						item.type,
						item.parentId,
						rawText ?? "",
						item.byteLength,
					);
					const stubBytes = utf8Length(JSON.stringify(stub));
					if (stubBytes <= maxEntriesBytes) {
						selectedReversed.push(stub);
						usedBytes += stubBytes;
						continue;
					}
				}
				budgetHit = true;
				break;
			}
			selectedReversed.push(entry);
			usedBytes += sep + entryBytes;
		}

		const entries = selectedReversed.reverse();
		if (budgetHit) {
			const omittedCount = candidate.length - entries.length;
			const firstIncludedBranchIdx = candidateStartIdx + omittedCount;
			hasMoreBefore = firstIncludedBranchIdx > 0;
			if (isDeltaAfter) {
				// Delta tail overflowed the wire budget: replace cleanly on N and N-1 Web clients
				// with the newest contiguous entries so no silent transcript hole is left behind.
				resync = true;
			}
		}
		return { index, branch, entries, hasMoreBefore, resync };
	} finally {
		await handle?.close().catch(() => {});
	}
}

/**
 * Streams a UTF-8-boundary-safe byte slice of a single entry via targeted `pread` without reading
 * the rest of the session file or loading the whole oversized entry into V8 memory.
 * When `options.maxSerializedDataBytes` is provided, dynamically shrinks the slice so
 * JSON-escaping (e.g. `\"`, `\\`, `\n`, `\u00xx`) never inflates the serialized reply past budget.
 */
export async function readSessionEntryChunkAsync(
	filePath: string,
	entryId: string,
	offset: number,
	maxLength: number,
	options?: { maxSerializedDataBytes?: number },
): Promise<{ data: string; byteLength: number; eof: boolean } | undefined> {
	const index = await readSessionFileIndexAsync(filePath);
	const item = index.byId.get(entryId);
	if (!item) return undefined;
	const total = item.byteLength;
	if (offset >= total) {
		return { data: "", byteLength: total, eof: true };
	}
	const remaining = total - offset;
	const sliceLen = Math.min(remaining, maxLength);
	const probeExtra = sliceLen < remaining ? 1 : 0;
	const toRead = sliceLen + probeExtra;
	const buf = Buffer.allocUnsafe(toRead);
	let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
	let filled = 0;
	try {
		handle = await openAsync(filePath, "r");
		while (filled < toRead) {
			const { bytesRead } = await handle.read(buf, filled, toRead - filled, item.byteOffset + offset + filled);
			if (bytesRead <= 0) break;
			filled += bytesRead;
		}
	} finally {
		await handle?.close().catch(() => {});
	}
	let end = alignUtf8Cut(buf, sliceLen, filled, remaining);
	if (options?.maxSerializedDataBytes !== undefined) {
		const maxJsonBytes = Math.max(16, Math.floor(options.maxSerializedDataBytes));
		let serialized = 2; // opening + closing JSON string quotes
		let fitEnd = 0;
		for (let i = 0; i < end; i++) {
			const cost = jsonEscapedByteCost(buf[i]!);
			if (serialized + cost > maxJsonBytes) break;
			serialized += cost;
			fitEnd = i + 1;
		}
		if (fitEnd < end) {
			end = alignUtf8Cut(buf, fitEnd, filled, remaining);
			if (end === 0 && filled > 0) {
				end = 1;
				while (end < filled && (buf[end]! & 0xc0) === 0x80) end++;
			}
		}
	}
	let data = buf.subarray(0, end).toString("utf8");
	if (options?.maxSerializedDataBytes !== undefined) {
		const maxJsonBytes = Math.max(16, Math.floor(options.maxSerializedDataBytes));
		while (end > 1) {
			const actual = utf8Length(JSON.stringify(data));
			if (actual <= maxJsonBytes) break;
			const excess = actual - maxJsonBytes;
			const shrinkBy = Math.max(1, Math.ceil(excess / 6));
			const nextEnd = alignUtf8Cut(buf, Math.max(1, end - shrinkBy), filled, remaining);
			if (nextEnd >= end) break;
			end = nextEnd;
			data = buf.subarray(0, end).toString("utf8");
		}
	}
	return { data, byteLength: total, eof: offset + end >= total };
}

/**
 * Reads the active post-compaction branch entries (plus latest `context-snapshot` / `system` entry)
 * directly from disk for read-only inspection of hibernated sessions without booting an `agent-host` worker.
 * Bounded to `maxTotalRawBytes` (8 MiB default) and skips single entries above `maxEntryBytes` (4 MiB).
 */
export async function readSessionActiveBranchEntriesAsync(
	filePath: string,
	leafId: string | null | undefined,
	options: { maxTotalRawBytes?: number; maxEntryBytes?: number } = {},
): Promise<SessionEntryRecord[]> {
	const index = await readSessionFileIndexAsync(filePath);
	const branch = buildIndexedBranchOrder(index, leafId ?? null);
	if (branch.length === 0) return [];
	const maxTotalRawBytes = Math.max(256 * 1024, Math.floor(options.maxTotalRawBytes ?? 8 * 1024 * 1024));
	const maxEntryBytes = Math.max(64 * 1024, Math.floor(options.maxEntryBytes ?? 4 * 1024 * 1024));

	// Walk back from leaf to latest compaction (if any), and keep enough prior entries to locate `firstKeptEntryId`
	// plus any `context-snapshot` entry if present earlier on the branch.
	let compactionIdx = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i]!.type === "compaction") {
			compactionIdx = i;
			break;
		}
	}

	let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
	try {
		handle = await openAsync(filePath, "r");
		const readItem = async (item: IndexedSessionEntry): Promise<SessionEntryRecord | undefined> => {
			if (item.byteLength <= 0 || item.byteLength > maxEntryBytes) return undefined;
			const buf = Buffer.allocUnsafe(item.byteLength);
			let filled = 0;
			while (filled < item.byteLength) {
				const { bytesRead } = await handle!.read(buf, filled, item.byteLength - filled, item.byteOffset + filled);
				if (bytesRead <= 0) break;
				filled += bytesRead;
			}
			try {
				return JSON.parse(buf.subarray(0, filled).toString("utf8")) as SessionEntryRecord;
			} catch {
				return undefined;
			}
		};

		let startIdx = 0;
		if (compactionIdx >= 0) {
			const compEntry = await readItem(branch[compactionIdx]!);
			const firstKeptId =
				compEntry && typeof compEntry.firstKeptEntryId === "string" && compEntry.firstKeptEntryId
					? compEntry.firstKeptEntryId
					: undefined;
			if (firstKeptId) {
				const keptIdx = branch.slice(0, compactionIdx).findIndex((item) => item.id === firstKeptId);
				startIdx = keptIdx >= 0 ? keptIdx : compactionIdx;
			} else {
				startIdx = compactionIdx;
			}
		}

		// Read candidate slice from newest backward within raw byte budget, always ensuring the latest `custom`
		// (context-snapshot) / `compaction` entries in the slice are prioritized.
		const slice = branch.slice(startIdx);
		const parsedByIdx = new Map<number, SessionEntryRecord>();
		let totalBytes = 0;
		for (let i = slice.length - 1; i >= 0; i--) {
			const item = slice[i]!;
			if (item.byteLength > maxEntryBytes) continue;
			if (totalBytes + item.byteLength > maxTotalRawBytes) {
				if (item.type !== "compaction" && item.type !== "custom") continue;
				if (totalBytes + item.byteLength > maxTotalRawBytes + maxEntryBytes) continue;
			}
			const parsed = await readItem(item);
			if (parsed) {
				parsedByIdx.set(i, parsed);
				totalBytes += item.byteLength;
			}
		}
		const out: SessionEntryRecord[] = [];
		for (let i = 0; i < slice.length; i++) {
			const entry = parsedByIdx.get(i);
			if (entry) out.push(entry);
		}
		return out;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/** Reads the latest non-empty assistant text from the session branch via index + single range read. */
export async function readLatestAssistantTextAsync(
	filePath: string,
	leafId: string | null,
): Promise<string | undefined> {
	const index = await readSessionFileIndexAsync(filePath);
	const branch = buildIndexedBranchOrder(index, leafId ?? null);
	let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
	try {
		for (let i = branch.length - 1; i >= 0; i--) {
			const item = branch[i]!;
			if (item.type !== "message" || item.messageRole !== "assistant" || item.oversized) continue;
			handle ??= await openAsync(filePath, "r");
			const buf = Buffer.allocUnsafe(item.byteLength);
			let filled = 0;
			while (filled < item.byteLength) {
				const { bytesRead } = await handle.read(buf, filled, item.byteLength - filled, item.byteOffset + filled);
				if (bytesRead <= 0) break;
				filled += bytesRead;
			}
			try {
				const parsed = JSON.parse(buf.subarray(0, filled).toString("utf8")) as {
					message?: { role?: unknown; content?: unknown };
				};
				if (parsed.message?.role !== "assistant") continue;
				const content = parsed.message.content;
				if (typeof content === "string" && content.trim().length > 0) return content.trim();
				if (Array.isArray(content)) {
					const text = content
						.map((block) =>
							block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string"
								? (block as { text: string }).text
								: "",
						)
						.join("")
						.trim();
					if (text.length > 0) return text;
				}
			} catch {
				continue;
			}
		}
		return undefined;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/**
 * Lightweight streaming scanner for session delete lineage discovery: reads header + `pi-extensions.session-link`
 * edges in 64 KiB chunks without loading multi-MB files into V8 strings.
 */
export async function readSessionHeaderAndLinksAsync(
	filePath: string,
): Promise<{ header?: SessionFileHeader; links: SessionLinkEdge[] }> {
	// Fast path: reuse cached index if bigint stat signature matches
	try {
		const st = await statAsync(filePath, { bigint: true });
		const cached = sessionIndexCache.get(filePath);
		if (
			cached &&
			cached.mtimeNs === st.mtimeNs &&
			cached.ctimeNs === st.ctimeNs &&
			cached.ino === st.ino &&
			cached.size === Number(st.size)
		) {
			return {
				...(cached.headerId
					? {
							header: {
								id: cached.headerId,
								...(cached.parentSession ? { parentSession: cached.parentSession } : {}),
							},
						}
					: {}),
				links: cached.links,
			};
		}
	} catch {
		return { links: [] };
	}

	const header = await readSessionFileHeaderAsync(filePath);
	const links: SessionLinkEdge[] = [];
	const needle = Buffer.from("pi-extensions.session-link", "utf8");
	let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
	try {
		handle = await openAsync(filePath, "r");
		const buf = Buffer.allocUnsafe(64 * 1024);
		let pos = 0;
		let lineChunks: Buffer[] = [];
		let lineBytes = 0;
		let oversized = false;
		const flushLine = () => {
			if (!oversized && lineBytes > 0) {
				const raw = lineChunks.length === 1 ? lineChunks[0]! : Buffer.concat(lineChunks);
				if (raw.includes(needle)) {
					try {
						const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
						const data = parsed.data as Record<string, unknown> | undefined;
						if (parsed.type === "custom" && parsed.customType === "pi-extensions.session-link" && data) {
							const childId = typeof data.sessionId === "string" ? data.sessionId : undefined;
							if (childId) {
								const childFile = typeof data.sessionFile === "string" ? data.sessionFile : undefined;
								links.push(childFile ? { childId, childFile } : { childId });
							}
						}
					} catch {
						/* ignore malformed line */
					}
				}
			}
			lineChunks = [];
			lineBytes = 0;
			oversized = false;
		};
		for (;;) {
			const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
			if (bytesRead <= 0) break;
			const view = buf.subarray(0, bytesRead);
			let start = 0;
			for (;;) {
				const nl = view.indexOf(0x0a, start);
				if (nl === -1) {
					const partLen = bytesRead - start;
					if (!oversized && partLen > 0) {
						if (lineBytes + partLen > LIMITS.oversizedEntryThreshold) {
							oversized = true;
							lineChunks = [];
						} else {
							lineChunks.push(Buffer.from(view.subarray(start, bytesRead)));
							lineBytes += partLen;
						}
					}
					break;
				}
				const partLen = nl - start;
				if (!oversized && partLen > 0) {
					if (lineBytes + partLen > LIMITS.oversizedEntryThreshold) {
						oversized = true;
						lineChunks = [];
					} else {
						lineChunks.push(Buffer.from(view.subarray(start, nl)));
						lineBytes += partLen;
					}
				}
				flushLine();
				start = nl + 1;
			}
			pos += bytesRead;
		}
		flushLine();
	} catch {
		/* unreadable */
	} finally {
		await handle?.close().catch(() => {});
	}
	return { ...(header ? { header } : {}), links };
}
