import type { NodeChannel } from "../channel";
import {
	type AgentAttachEntry,
	type AgentContextUsage,
	type AgentInfo,
	type AgentRecentStep,
	type AgentTelemetrySnapshot,
	type AgentKind,
	type AgentModelProviderCatalog,
	type AgentRunState,
	type AgentSlashCommand,
	type AskUserOption,
	type AskUserPayload,
	type AskUserQuestion,
	type Checkout,
	type DiffReviewPayload,
	type FindingsPickerItem,
	type FailedTurn,
	type FindingsPickerPayload,
	type HerderReviewPayload,
	isAgentKind,
	isConversationTools,
	type PendingAgentUIRequest,
	type Results,
	type SessionEntryRecord,
	sanitize,
	type TerminalInfo,
} from "../contract";
import { sanitizeSlashCommands } from "../slash-commands";
import { deepValueEqual } from "../stream-store";
import { extractOversizedUserStubText, isOversizedSessionEntry } from "../workspace/userEntryMedia";
import type { AgentThreadState, NodeView, OptimisticUserPrompt, PaneSessionView } from "./types";

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const VALID_RUN_STATES: ReadonlySet<string> = new Set([
	"idle",
	"running",
	"waiting_input",
	"waiting_approval",
	"interrupted",
	"hibernated",
	"queued",
]);

export function normalizeRunState(value: unknown): AgentRunState {
	return typeof value === "string" && VALID_RUN_STATES.has(value) ? (value as AgentRunState) : "idle";
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const TELEMETRY_ONLY_AGENT_KEYS: ReadonlySet<string> = new Set(["telemetry", "contextUsage", "updatedAt"]);

/**
 * Compares two `AgentInfo` records across all structural fields while ignoring high-frequency
 * `telemetry`, `contextUsage`, and `updatedAt` ticks so telemetry-only `agent.status` updates can
 * short-circuit root snapshot emission.
 */
export function agentStructuralEqual(a: AgentInfo, b: AgentInfo): boolean {
	if (a === b) return true;
	const recA = a as unknown as Record<string, unknown>;
	const recB = b as unknown as Record<string, unknown>;
	for (const key of Object.keys(recA)) {
		if (TELEMETRY_ONLY_AGENT_KEYS.has(key)) continue;
		if (!deepValueEqual(recA[key], recB[key])) return false;
	}
	for (const key of Object.keys(recB)) {
		if (TELEMETRY_ONLY_AGENT_KEYS.has(key)) continue;
		if (!Object.hasOwn(recA, key) && recB[key] !== undefined) return false;
	}
	return agentLiveTelemetryEqual(a.telemetry, b.telemetry);
}

/** Live-relevant telemetry fields: recent steps (live step & count), compactions and model history. */
export function agentLiveTelemetryEqual(a: AgentTelemetrySnapshot | undefined, b: AgentTelemetrySnapshot | undefined): boolean {
	if (a === b) return true;
	return (
		deepValueEqual(a?.recent, b?.recent) &&
		a?.compactions === b?.compactions &&
		deepValueEqual(a?.models, b?.models)
	);
}

export function emptyThread(agentId: string, attached: boolean, agent?: AgentInfo): AgentThreadState {
	return {
		agentId,
		attached,
		hydrationState: "unloaded",
		generation: agent?.generation ?? 0,
		sessionId: agent?.sessionId ?? "",
		leafId: agent?.leafId ?? null,
		entries: [],
		hasMoreBefore: false,
		resync: false,
		runState: agent?.runState ?? "idle",
		streamingMessages: [],
		bashExecutions: [],
		processes: [],
		loadedEntries: {},
		notices: [],
		resolvedApprovals: [],
		optimisticPrompts: [],
		rotating: false,
		compacting: false,
	};
}

export const optSanitized = (v: unknown): string | undefined => (typeof v === "string" ? sanitize(v) : undefined);
export const optTrimmed = (v: unknown): string | undefined => (typeof v === "string" ? sanitize(v).trim() || undefined : undefined);
export const nonNegFinite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

export function mergeThreadCommands(
	base: { availableCommands?: AgentSlashCommand[]; lastKnownCommands?: AgentSlashCommand[] },
	incoming: AgentSlashCommand[] | undefined,
): { availableCommands?: AgentSlashCommand[]; lastKnownCommands?: AgentSlashCommand[] } {
	const availableCommands = incoming !== undefined ? incoming : base.availableCommands;
	const lastKnownCommands =
		incoming && incoming.length > 0
			? incoming
			: (base.lastKnownCommands ?? (availableCommands && availableCommands.length > 0 ? availableCommands : undefined));
	return {
		...(availableCommands !== undefined ? { availableCommands } : {}),
		...(lastKnownCommands !== undefined ? { lastKnownCommands } : {}),
	};
}

export function hasEntryId(entries: readonly AgentAttachEntry[], id: string): boolean {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i]?.id === id) return true;
	}
	return false;
}

export function lastLoadedEntryId(thread: AgentThreadState | undefined): string | undefined {
	const last = thread?.entries.at(-1);
	return last && typeof last.id === "string" && last.id.length > 0 ? last.id : undefined;
}

export function entryMessageRole(entry: AgentAttachEntry | Record<string, unknown> | undefined): string | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const rec = entry as Record<string, unknown>;
	if (rec.type !== "message") return undefined;
	const msg = asRecord(rec.message);
	return typeof msg?.role === "string" ? msg.role : undefined;
}

export function mergeEntriesById(
	existing: readonly AgentAttachEntry[],
	incoming: readonly AgentAttachEntry[],
	prepend = false,
): AgentAttachEntry[] {
	const seen = new Set<string>();
	const out: AgentAttachEntry[] = [];
	const order = prepend ? [...incoming, ...existing] : [...existing, ...incoming];
	for (const item of order) {
		if (!item || typeof item.id !== "string" || seen.has(item.id)) continue;
		seen.add(item.id);
		out.push(item);
	}
	return out;
}

export function applyGapSafeEntry(
	entries: readonly AgentAttachEntry[],
	leafId: string | null,
	rawEntry: unknown,
	checkGap: boolean,
): { entries: AgentAttachEntry[]; leafId: string | null; appended?: SessionEntryRecord } {
	const rec = asRecord(rawEntry);
	if (!rec || typeof rec.id !== "string" || typeof rec.type !== "string") {
		return { entries: entries as AgentAttachEntry[], leafId };
	}
	const record = rec as SessionEntryRecord;
	const parentId = typeof record.parentId === "string" && record.parentId.length > 0 ? record.parentId : null;
	if (checkGap && parentId !== null && !hasEntryId(entries, parentId)) {
		return { entries: entries as AgentAttachEntry[], leafId };
	}
	return { entries: mergeEntriesById(entries, [record], false), leafId: record.id, appended: record };
}

function extractUserTextFromMessageContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const item = asRecord(block);
		if (item?.type === "text" && typeof item.text === "string") {
			parts.push(item.text);
		}
	}
	return parts.join("");
}

/**
 * Reconciles pending optimistic user prompt bubbles against persisted `SessionEntry` records.
 * Returns unmatched prompts plus `{ entryId, promptId }` pairs so `handoffKeys` preserves DOM identity
 * and prevents `pika-bubble-morph` from replaying on `entry_appended`.
 */
export function reconcileOptimisticPromptsWithEntries(
	prompts: readonly OptimisticUserPrompt[],
	agentId: string | undefined,
	entries: readonly AgentAttachEntry[],
): {
	remaining: OptimisticUserPrompt[];
	matched: Array<{ entryId: string; promptId: string }>;
} {
	if (!agentId || prompts.length === 0) return { remaining: [], matched: [] };
	const forAgent = prompts.filter((p) => p.agentId === agentId);
	if (forAgent.length === 0) return { remaining: [], matched: [] };

	const entryIndexById = new Map<string, number>();
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry) entryIndexById.set(entry.id, i);
	}

	const startIndexOf = (prompt: OptimisticUserPrompt): number => {
		if (prompt.baselineLastEntryId !== null) {
			const anchorIdx = entryIndexById.get(prompt.baselineLastEntryId);
			if (anchorIdx !== undefined) return anchorIdx + 1;
		}
		return 0;
	};

	const startIndices = forAgent.map(startIndexOf);
	const minStart = Math.min(...startIndices);
	const newUserEntries: Array<{ idx: number; entryId: string; text: string }> = [];
	const newAssistantIndices: number[] = [];

	for (let i = minStart; i < entries.length; i++) {
		const entry = entries[i];
		if (!entry) continue;
		if (isOversizedSessionEntry(entry)) {
			const stubText = extractOversizedUserStubText(entry);
			if (stubText !== undefined) {
				newUserEntries.push({
					idx: i,
					entryId: entry.id,
					text: stubText.trim(),
				});
			}
			continue;
		}
		const rec = entry as SessionEntryRecord;
		const msg = asRecord(rec.message);
		if (msg?.role === "user") {
			newUserEntries.push({
				idx: i,
				entryId: rec.id,
				text: extractUserTextFromMessageContent(msg.content).trim(),
			});
		} else if (msg?.role === "assistant") {
			newAssistantIndices.push(i);
		}
	}

	const consumed = new Array<boolean>(newUserEntries.length).fill(false);
	const remaining: OptimisticUserPrompt[] = [];
	const matched: Array<{ entryId: string; promptId: string }> = [];
	let maxMatchedIdx = -1;
	let maxMatchedEntryId: string | null = null;

	const consume = (pos: number, promptId: string): boolean => {
		if (pos < 0) return false;
		consumed[pos] = true;
		const matchedItem = newUserEntries[pos]!;
		matched.push({ entryId: matchedItem.entryId, promptId });
		if (matchedItem.idx > maxMatchedIdx) {
			maxMatchedIdx = matchedItem.idx;
			maxMatchedEntryId = matchedItem.entryId;
		}
		return true;
	};

	for (let pIdx = 0; pIdx < forAgent.length; pIdx++) {
		const p = forAgent[pIdx]!;
		const minIdx = Math.max(startIndices[pIdx]!, maxMatchedIdx + 1);
		const target = p.text.trim();
		if (
			consume(
				newUserEntries.findIndex((item, pos) => !consumed[pos] && item.idx >= minIdx && item.text === target),
				p.id,
			)
		) {
			continue;
		}
		if (p.settled) {
			if (
				consume(
					newUserEntries.findIndex((item, pos) => !consumed[pos] && item.idx >= minIdx),
					p.id,
				)
			)
				continue;
			if (newAssistantIndices.some((idx) => idx >= minIdx)) continue;
		}
		remaining.push(
			maxMatchedEntryId !== null && startIndices[pIdx]! <= maxMatchedIdx ? { ...p, baselineLastEntryId: maxMatchedEntryId } : p,
		);
	}

	return { remaining, matched };
}

const MAX_ESTIMATE_DEPTH = 16;
const MAX_ESTIMATE_ARRAY_EXACT = 128;
const entryBytesCache = new WeakMap<AgentAttachEntry, number>();

export function estimateValueBytes(value: unknown, depth = 0, seen?: Set<object>): number {
	if (value === null || value === undefined) return 8;
	if (typeof value === "string") return value.length * 2 + 16;
	if (typeof value === "number" || typeof value === "boolean") return 16;
	if (typeof value !== "object") return 16;
	if (value instanceof ArrayBuffer) return value.byteLength + 32;
	if (ArrayBuffer.isView(value)) return value.byteLength + 32;
	if (depth >= MAX_ESTIMATE_DEPTH) {
		if (Array.isArray(value)) return 32 + value.length * 128;
		return 256;
	}
	const visited = seen ?? new Set<object>();
	if (visited.has(value)) return 16;
	visited.add(value);
	try {
		if (Array.isArray(value)) {
			const len = value.length;
			let total = 32;
			if (len <= MAX_ESTIMATE_ARRAY_EXACT) {
				for (let i = 0; i < len; i++) total += estimateValueBytes(value[i], depth + 1, visited);
				return total;
			}
			// Sample head, tail, and strided middle so large arrays of big payloads (e.g. tool outputs/images) are never underestimated.
			const sampleIndices = new Set<number>();
			for (let i = 0; i < 48; i++) sampleIndices.add(i);
			for (let i = len - 32; i < len; i++) sampleIndices.add(i);
			const stride = Math.max(1, Math.floor((len - 80) / 48));
			for (let i = 48; i < len - 32 && sampleIndices.size < MAX_ESTIMATE_ARRAY_EXACT; i += stride) {
				sampleIndices.add(i);
			}
			let sampledBytes = 0;
			for (const idx of sampleIndices) sampledBytes += estimateValueBytes(value[idx], depth + 1, visited);
			const avgBytes = Math.max(64, sampledBytes / sampleIndices.size);
			return Math.round(total + sampledBytes + (len - sampleIndices.size) * avgBytes);
		}
		let total = 48;
		const keys = Object.keys(value as Record<string, unknown>);
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i]!;
			total += key.length * 2 + 16 + estimateValueBytes((value as Record<string, unknown>)[key], depth + 1, visited);
		}
		return total;
	} finally {
		visited.delete(value);
	}
}

export function estimateEntryBytes(entry: AgentAttachEntry): number {
	const cached = entryBytesCache.get(entry);
	if (cached !== undefined) return cached;
	const bytes = estimateValueBytes(entry);
	entryBytesCache.set(entry, bytes);
	return bytes;
}

export function estimateLoadedEntriesBytes(loadedEntries: Record<string, string>): number {
	let bytes = 0;
	for (const [key, text] of Object.entries(loadedEntries)) {
		bytes += key.length * 2 + text.length * 2 + 32;
	}
	return bytes;
}

export function estimateThreadBytes(thread: AgentThreadState): number {
	let bytes = 256 + estimateLoadedEntriesBytes(thread.loadedEntries);
	for (let i = 0; i < thread.entries.length; i++) {
		bytes += estimateEntryBytes(thread.entries[i]!);
	}
	if (thread.streamingMessages.length > 0) bytes += estimateValueBytes(thread.streamingMessages);
	if (thread.bashExecutions.length > 0) bytes += estimateValueBytes(thread.bashExecutions);
	if (thread.orchestrationState !== undefined) bytes += estimateValueBytes(thread.orchestrationState);
	if (thread.processes.length > 0) bytes += estimateValueBytes(thread.processes);
	if (thread.notices.length > 0) bytes += estimateValueBytes(thread.notices);
	if (thread.resolvedApprovals && thread.resolvedApprovals.length > 0) bytes += estimateValueBytes(thread.resolvedApprovals);
	if (thread.optimisticPrompts && thread.optimisticPrompts.length > 0) bytes += estimateValueBytes(thread.optimisticPrompts);
	if (thread.inflight !== undefined) bytes += estimateValueBytes(thread.inflight);
	return bytes;
}

export function extractAvailableCommands(payload: unknown): AgentSlashCommand[] | undefined {
	const rec = asRecord(payload);
	if (!rec || !Array.isArray(rec.availableCommands)) return undefined;
	return sanitizeSlashCommands(rec.availableCommands);
}

export function decodeBase64Bytes(data: string): Uint8Array {
	const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
	const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
	const binary = atob(padded);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

/** Untrusted text from a node, cleaned for display (NODE.md, "Untrusted text"). */
export function cleanTerminal(info: TerminalInfo): TerminalInfo {
	const label = sanitize(info.label).trim();
	const { label: _raw, ...rest } = info;
	return { ...rest, title: sanitize(info.title), cwd: sanitize(info.cwd), ...(label ? { label } : {}) };
}

function parseDiffReviewPayload(raw: unknown): DiffReviewPayload | undefined {
	const obj = asRecord(raw);
	if (!obj || typeof obj.path !== "string" || typeof obj.before !== "string" || typeof obj.after !== "string") return undefined;
	const lintError = optSanitized(obj.lintError);
	return {
		path: sanitize(obj.path),
		before: obj.before,
		after: obj.after,
		...(obj.tool === "edit" || obj.tool === "write" ? { tool: obj.tool } : {}),
		...(typeof obj.existed === "boolean" ? { existed: obj.existed } : {}),
		...(typeof obj.diff === "string" ? { diff: obj.diff } : {}),
		...(Array.isArray(obj.findings)
			? { findings: obj.findings.filter((item): item is Record<string, unknown> => asRecord(item) !== undefined) }
			: {}),
		...(lintError !== undefined ? { lintError } : {}),
	};
}

function parseFindingsPickerPayload(raw: unknown): FindingsPickerPayload | undefined {
	const obj = asRecord(raw);
	if (!obj || !Array.isArray(obj.findings)) return undefined;
	const findings: FindingsPickerItem[] = [];
	for (const item of obj.findings) {
		const rec = asRecord(item);
		if (!rec || typeof rec.id !== "string" || typeof rec.title !== "string" || typeof rec.summary !== "string") continue;
		const optFields: Partial<FindingsPickerItem> = {};
		for (const key of ["kind", "effort", "risk", "confidence", "evidence"] as const) {
			const val = optSanitized(rec[key]);
			if (val !== undefined) optFields[key] = val;
		}
		findings.push({
			id: sanitize(rec.id),
			title: sanitize(rec.title),
			summary: sanitize(rec.summary),
			...optFields,
			...(typeof rec.recommended === "boolean" ? { recommended: rec.recommended } : {}),
			...(Array.isArray(rec.dependsOn) ? { dependsOn: rec.dependsOn.filter((d): d is string => typeof d === "string").map(sanitize) } : {}),
		});
	}
	if (findings.length === 0) return undefined;
	const title = optSanitized(obj.title);
	return { ...(title !== undefined ? { title } : {}), findings };
}

function parseHerderReviewPayload(raw: unknown): HerderReviewPayload | undefined {
	const obj = asRecord(raw);
	if (!obj) return undefined;
	const footerNote = optSanitized(obj.footerNote);
	return {
		...(obj.kind === "goal" || obj.kind === "delivery" || obj.kind === "confirm" ? { kind: obj.kind } : {}),
		...(typeof obj.markdown === "string" ? { markdown: obj.markdown } : {}),
		...(typeof obj.body === "string" ? { body: obj.body } : {}),
		...(typeof obj.summary === "string" ? { summary: obj.summary } : {}),
		...(footerNote !== undefined ? { footerNote } : {}),
		...(typeof obj.allowNote === "boolean" ? { allowNote: obj.allowNote } : {}),
	};
}

function parseAskUserPayload(raw: unknown): AskUserPayload | undefined {
	const obj = asRecord(raw);
	if (!obj || !Array.isArray(obj.questions)) return undefined;
	const questions: AskUserQuestion[] = [];
	for (const rawQ of obj.questions) {
		if (questions.length >= 8) break;
		const rec = asRecord(rawQ);
		if (!rec || typeof rec.id !== "string" || typeof rec.prompt !== "string") continue;
		const id = sanitize(rec.id).trim();
		const prompt = sanitize(rec.prompt).trim();
		if (!id || !prompt) continue;

		const options: AskUserOption[] = [];
		if (Array.isArray(rec.options)) {
			for (const rawOpt of rec.options) {
				if (options.length >= 16) break;
				const opt = asRecord(rawOpt);
				if (!opt || typeof opt.id !== "string" || typeof opt.label !== "string") continue;
				const optId = sanitize(opt.id).trim();
				const optLabel = sanitize(opt.label).trim();
				if (!optId || !optLabel) continue;
				const desc = optSanitized(opt.description);
				const badge = optSanitized(opt.badge);
				options.push({
					id: optId,
					label: optLabel,
					...(desc !== undefined ? { description: desc } : {}),
					...(badge !== undefined ? { badge } : {}),
					...(typeof opt.recommended === "boolean" ? { recommended: opt.recommended } : {}),
				});
			}
		}

		const header = optSanitized(rec.header);
		const description = optSanitized(rec.description);
		const placeholder = optSanitized(rec.placeholder);
		const kind = rec.kind === "single" || rec.kind === "multi" || rec.kind === "text" ? rec.kind : undefined;
		questions.push({
			id,
			prompt,
			...(header !== undefined ? { header } : {}),
			...(description !== undefined ? { description } : {}),
			...(kind !== undefined ? { kind } : {}),
			...(options.length > 0 ? { options } : {}),
			...(typeof rec.allowOther === "boolean" ? { allowOther: rec.allowOther } : {}),
			...(placeholder !== undefined ? { placeholder } : {}),
			...(typeof rec.required === "boolean" ? { required: rec.required } : {}),
		});
	}
	if (questions.length === 0) return undefined;
	const title = optSanitized(obj.title);
	const description = optSanitized(obj.description);
	const submitLabel = optSanitized(obj.submitLabel);
	return {
		...(title !== undefined ? { title } : {}),
		...(description !== undefined ? { description } : {}),
		questions,
		...(submitLabel !== undefined ? { submitLabel } : {}),
	};
}

export function parsePendingAgentUIRequest(raw: unknown, fallbackCreatedAt = 0): PendingAgentUIRequest | undefined {
	const req = asRecord(raw);
	if (!req) return undefined;
	const id = typeof req.id === "string" ? req.id : "";
	const method = req.method;
	if (!id || typeof method !== "string") return undefined;
	const title = sanitize(typeof req.title === "string" ? req.title : "");
	const createdAt = typeof req.createdAt === "number" ? req.createdAt : fallbackCreatedAt;
	const timeout = typeof req.timeout === "number" ? req.timeout : undefined;
	const timedBase = { id, title, ...(timeout !== undefined ? { timeout } : {}), createdAt };
	switch (method) {
		case "select":
			return {
				...timedBase,
				method: "select",
				options: Array.isArray(req.options) ? req.options.filter((o): o is string => typeof o === "string").map(sanitize) : [],
			};
		case "confirm":
			return { ...timedBase, method: "confirm", message: sanitize(typeof req.message === "string" ? req.message : "") };
		case "input": {
			const placeholder = optSanitized(req.placeholder);
			return { ...timedBase, method: "input", ...(placeholder !== undefined ? { placeholder } : {}) };
		}
		case "editor": {
			const prefill = optSanitized(req.prefill);
			return { id, method: "editor", title, ...(prefill !== undefined ? { prefill } : {}), createdAt };
		}
		case "diff_review": {
			const payload = parseDiffReviewPayload(req.payload);
			return payload ? { ...timedBase, method: "diff_review", payload } : undefined;
		}
		case "findings_picker": {
			const payload = parseFindingsPickerPayload(req.payload);
			return payload ? { ...timedBase, method: "findings_picker", payload } : undefined;
		}
		case "herder_review": {
			const payload = parseHerderReviewPayload(req.payload);
			return payload ? { ...timedBase, method: "herder_review", payload } : undefined;
		}
		case "ask_user": {
			const payload = parseAskUserPayload(req.payload);
			return payload ? { ...timedBase, method: "ask_user", payload } : undefined;
		}
		default:
			return undefined;
	}
}

export function parsePendingRequests(raw: unknown): PendingAgentUIRequest[] {
	return Array.isArray(raw)
		? raw.map((req) => parsePendingAgentUIRequest(req)).filter((req): req is PendingAgentUIRequest => req !== undefined)
		: [];
}

function parseAgentContextUsage(raw: unknown): AgentContextUsage | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const tokens = nonNegFinite(rec.tokens);
	const contextWindow =
		typeof rec.contextWindow === "number" && Number.isFinite(rec.contextWindow) && rec.contextWindow >= 1 ? rec.contextWindow : undefined;
	const percent = typeof rec.percent === "number" && Number.isFinite(rec.percent) ? rec.percent : undefined;
	if (tokens === undefined || contextWindow === undefined || percent === undefined) return undefined;
	return {
		tokens: Math.round(tokens),
		contextWindow: Math.round(contextWindow),
		percent: Math.max(0, Math.min(100, Math.round(percent))),
	};
}

function parseSessionModes(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of raw) {
		const clean = optTrimmed(item);
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
		if (out.length >= 64) break;
	}
	return out;
}

export function cleanSessionInfoName(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	return (
		sanitize(raw)
			.replace(/[\r\n\t]+/g, " ")
			.replace(/\s+/g, " ")
			.trim() || undefined
	);
}

export function latestSessionInfoName(entries: readonly AgentAttachEntry[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const item = asRecord(entries[i]);
		if (item?.type === "session_info") return cleanSessionInfoName(item.name);
	}
	return undefined;
}

export function withAgentSessionName(agent: AgentInfo, nextName: string | undefined): AgentInfo {
	if (nextName === agent.name) return agent;
	if (nextName) return { ...agent, name: nextName };
	const { name: _dropped, ...rest } = agent;
	return rest;
}

function cleanRecentStep(raw: unknown): AgentRecentStep | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const kind = optTrimmed(rec.kind);
	if (!kind || kind.length > 24) return undefined;
	const at = nonNegFinite(rec.at);
	if (at === undefined) return undefined;
	const what = optTrimmed(rec.what);
	const n = typeof rec.n === "number" && Number.isSafeInteger(rec.n) && rec.n >= 1 ? rec.n : undefined;
	return {
		kind,
		...(what && what.length <= 64 ? { what } : {}),
		at: Math.floor(at),
		...(rec.live === true ? { live: true } : {}),
		...(n !== undefined ? { n } : {}),
		...(rec.bad === true ? { bad: true } : {}),
	};
}

function cleanTelemetry(raw: unknown): AgentTelemetrySnapshot | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const out = { ...(rec as AgentTelemetrySnapshot) };
	if (Array.isArray(rec.recent)) {
		const recent = rec.recent
			.map(cleanRecentStep)
			.filter((step): step is AgentRecentStep => step !== undefined)
			.slice(0, 8);
		if (recent.length > 0) out.recent = recent;
		else delete out.recent;
	} else {
		delete out.recent;
	}
	if (typeof rec.compactions === "number" && Number.isFinite(rec.compactions) && rec.compactions >= 0) {
		out.compactions = Math.floor(rec.compactions);
	} else {
		delete out.compactions;
	}
	if (Array.isArray(rec.models)) {
		const seen = new Set<string>();
		const models: string[] = [];
		for (const item of rec.models) {
			const id = optTrimmed(item);
			if (!id || id.length > 160 || seen.has(id)) continue;
			seen.add(id);
			models.push(id);
			if (models.length >= 8) break;
		}
		if (models.length > 0) out.models = models;
		else delete out.models;
	} else {
		delete out.models;
	}
	return out;
}

function cleanFailedTurn(raw: unknown): FailedTurn | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const turn = typeof rec.turn === "number" && Number.isSafeInteger(rec.turn) && rec.turn >= 1 ? rec.turn : undefined;
	if (turn === undefined) return undefined;
	const reason = optSanitized(rec.reason);
	const kind = optTrimmed(rec.kind);
	return {
		turn,
		...(reason ? { reason: reason.slice(0, 256) } : {}),
		...(kind && kind.length <= 24 ? { kind } : {}),
	};
}

/** Untrusted metadata from a managed `AgentSession` or `Conversation`, cleaned for display. */
export function cleanAgent(info: AgentInfo): AgentInfo {
	const {
		name: rawName,
		provider,
		model,
		thinking,
		sessionId,
		rootSessionId,
		sessionFile,
		worktreePath,
		contextUsage,
		sessionModes,
		kind,
		workspaceId,
		projectId,
		projectKey,
		projectName,
		projectRoot,
		conversationTools,
		activeDescendants,
		subagents,
		face,
		telemetry,
		failedTurn,
		interruptedByRestart,
		...rest
	} = info;
	const name = optTrimmed(rawName);
	const cleanSessionId = optSanitized(sessionId) ?? "";
	const cleanRootSessionId = optSanitized(rootSessionId) ?? cleanSessionId;
	const cleanContextUsage = parseAgentContextUsage(contextUsage);
	const cleanSessionModes = parseSessionModes(sessionModes);
	const cleanKind: AgentKind | undefined = isAgentKind(kind) ? kind : undefined;
	const isConv = cleanKind === "conversation";
	const cleanActiveDescendants = nonNegFinite(activeDescendants);
	const cleanSubagents = nonNegFinite(subagents);
	const cleanFace = typeof face === "number" && Number.isSafeInteger(face) && face >= 0 && face <= 24 ? face : undefined;
	const cleanTelemetryValue = cleanTelemetry(telemetry);
	const cleanFailedTurnValue = cleanFailedTurn(failedTurn);
	const optStrings: Partial<AgentInfo> = {};
	for (const [k, v] of [
		["provider", provider],
		["model", model],
		["thinking", thinking],
		["sessionFile", sessionFile],
		["worktreePath", worktreePath],
	] as const) {
		const s = optSanitized(v);
		if (s !== undefined) optStrings[k] = s;
	}
	const cleanProjectId: string | null | undefined = isConv ? undefined : projectId === null ? null : optTrimmed(projectId);
	if (!isConv) {
		for (const [k, v] of [
			["workspaceId", workspaceId],
			["projectKey", projectKey],
			["projectName", projectName],
			["projectRoot", projectRoot],
		] as const) {
			const s = optTrimmed(v);
			if (s !== undefined) optStrings[k] = s;
		}
	}
	return {
		...rest,
		sessionId: cleanSessionId,
		rootSessionId: cleanRootSessionId,
		runState: normalizeRunState(info.runState),
		archived: Boolean(info.archived),
		pinned: Boolean(info.pinned),
		generation: typeof info.generation === "number" ? info.generation : 0,
		leafId: typeof info.leafId === "string" ? sanitize(info.leafId) : null,
		cwd: optSanitized(info.cwd) ?? "",
		...(name ? { name } : {}),
		...(cleanProjectId !== undefined ? { projectId: cleanProjectId } : {}),
		...optStrings,
		...(cleanContextUsage ? { contextUsage: cleanContextUsage } : {}),
		...(cleanSessionModes !== undefined ? { sessionModes: cleanSessionModes } : {}),
		...(cleanKind ? { kind: cleanKind } : {}),
		...(isConv && isConversationTools(conversationTools) ? { conversationTools: { ...conversationTools } } : {}),
		...(cleanActiveDescendants !== undefined ? { activeDescendants: Math.floor(cleanActiveDescendants) } : {}),
		...(cleanSubagents !== undefined ? { subagents: Math.floor(cleanSubagents) } : {}),
		...(cleanFace !== undefined ? { face: cleanFace } : {}),
		...(cleanTelemetryValue ? { telemetry: cleanTelemetryValue } : {}),
		...(cleanFailedTurnValue ? { failedTurn: cleanFailedTurnValue } : {}),
		...(interruptedByRestart
			? {
					interruptedByRestart: {
						...interruptedByRestart,
						...(interruptedByRestart.doing ? { doing: sanitize(interruptedByRestart.doing) } : {}),
					},
				}
			: {}),
		pendingRequests: parsePendingRequests(info.pendingRequests),
	};
}

export function normalizeAgentModelProviders(result: Results["agent.models"]): Results["agent.models"] {
	const providers: AgentModelProviderCatalog[] = Array.isArray(result.providers)
		? result.providers.map((entry) => ({
				providerId: sanitize(entry.providerId),
				name: sanitize(entry.name),
				configured: Boolean(entry.configured),
				models: Array.isArray(entry.models)
					? entry.models.map((m) => {
							const input = nonNegFinite(m.cost?.input);
							const output = nonNegFinite(m.cost?.output);
							const cacheRead = nonNegFinite(m.cost?.cacheRead);
							const cacheWrite = nonNegFinite(m.cost?.cacheWrite);
							const cost =
								input !== undefined && output !== undefined
									? {
											input,
											output,
											...(cacheRead !== undefined ? { cacheRead } : {}),
											...(cacheWrite !== undefined ? { cacheWrite } : {}),
										}
									: undefined;
							const name = optSanitized(m.name);
							const rawLevels = Array.isArray(m.thinkingLevels)
								? m.thinkingLevels.filter(
										(lvl): lvl is "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" =>
											lvl === "off" ||
											lvl === "minimal" ||
											lvl === "low" ||
											lvl === "medium" ||
											lvl === "high" ||
											lvl === "xhigh" ||
											lvl === "max",
									)
								: undefined;
							const thinkingLevels = rawLevels && rawLevels.length > 0 ? rawLevels : undefined;
							return {
								id: sanitize(m.id),
								...(name !== undefined ? { name } : {}),
								...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
								...(thinkingLevels ? { thinkingLevels } : {}),
								...(typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow) && m.contextWindow > 0
									? { contextWindow: Math.round(m.contextWindow) }
									: {}),
								...(cost ? { cost } : {}),
							};
						})
					: [],
			}))
		: [];
	return { providers };
}

/** True iff `agent` belongs to the repo-less `Conversation` domain (`RFC-008`). */
export function isConversationAgent(agent: Pick<AgentInfo, "kind"> | undefined): boolean {
	return agent?.kind === "conversation";
}

/** True iff `view` is connected and advertises `capability` in `welcome.capabilities`. */
export function nodeHasCapability(view: Pick<NodeView, "link"> | undefined, capability: string): boolean {
	return view?.link.kind === "ready" && view.link.welcome.capabilities.includes(capability);
}

/** The node's order of checkouts: by name, case aside, then by path. */
export function compareCheckouts(a: Checkout, b: Checkout): number {
	const byName = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
	return byName || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/** A pane's name: the user's name for it, else its terminal title, else its program, else "Shell". */
export function paneLabel(terminal: TerminalInfo): string {
	return terminal.label || terminal.title || terminal.argv[0] || "Shell";
}

const HOME_ROOT_RE = /^(?:\/(?:home|Users)\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)$/;

function normalizeDirPath(path: string): string {
	const cleaned = sanitize(path).trim().replace(/\\/g, "/");
	return cleaned.length > 1 ? cleaned.replace(/\/+$/, "") : cleaned;
}

function isHomeDirectory(cwd: string, home?: string): boolean {
	const normCwd = normalizeDirPath(cwd);
	if (!normCwd) return false;
	if (normCwd === "~") return true;
	const normHome = home ? normalizeDirPath(home) : "";
	if (normHome && normHome !== "/" && normCwd === normHome) return true;
	return HOME_ROOT_RE.test(normCwd);
}

/** A managed `AgentSession`'s display label. */
export function agentLabel(agent: AgentInfo, home?: string): string {
	const name = sanitize(agent.name).trim();
	if (name) return name;
	if (agent.kind === "conversation") return "New conversation";
	const cwd = sanitize(agent.cwd);
	if (isHomeDirectory(cwd, home)) return "Coding agent";
	const normCwd = normalizeDirPath(cwd);
	const folder = normCwd.slice(normCwd.lastIndexOf("/") + 1);
	return folder || sanitize(agent.model) || agent.agentId;
}

/** `path` with the node's home directory as `~`. */
export function homePath(path: string, home: string | undefined): string {
	if (!home || home === "/") return path;
	if (path === home) return "~";
	return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/**
 * Where the pane is now, for paths relative to it: the shell's directory from `term.cwd`
 * (falling back to where the terminal started if `term.cwd` fails or the terminal exited).
 */
export async function paneCwd(request: NodeChannel["request"], terminal: TerminalInfo): Promise<string> {
	const started = paneSession(terminal).cwd;
	if (terminal.exited) return started;
	try {
		const { cwd } = await request("term.cwd", { terminalId: terminal.terminalId });
		return cwd.startsWith("/") ? cwd : started;
	} catch {
		return started;
	}
}

/** What a pane's header shows of its terminal context: the terminal's cwd. */
export function paneSession(terminal: TerminalInfo): PaneSessionView {
	return { cwd: terminal.cwd };
}
