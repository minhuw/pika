import { type NodeChannel, NodeRequestError } from "../channel";
import {
	type AgentAttachEntry,
	type AgentContextUsage,
	type AgentInfo,
	type AgentKind,
	type AgentModelProviderCatalog,
	type AgentRunState,
	type AgentSlashCommand,
	type BridgeStatus,
	type Checkout,
	type DiffReviewPayload,
	type FindingsPickerItem,
	type FindingsPickerPayload,
	type HerderReviewPayload,
	isAgentKind,
	isBotPermissionMode,
	isConversationTools,
	type PaneView,
	type PendingAgentUIRequest,
	type Results,
	type SessionEntryRecord,
	sanitize,
	type TerminalInfo,
} from "../contract";
import { sanitizeSlashCommands } from "../slash-commands";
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

export function structuralValueEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!structuralValueEqual(a[i], b[i])) return false;
		}
		return true;
	}
	const recA = a as Record<string, unknown>;
	const recB = b as Record<string, unknown>;
	const keysA = Object.keys(recA);
	const keysB = Object.keys(recB);
	if (keysA.length !== keysB.length) return false;
	for (const key of keysA) {
		if (!Object.hasOwn(recB, key)) return false;
		if (!structuralValueEqual(recA[key], recB[key])) return false;
	}
	return true;
}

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
		if (!structuralValueEqual(recA[key], recB[key])) return false;
	}
	for (const key of Object.keys(recB)) {
		if (TELEMETRY_ONLY_AGENT_KEYS.has(key)) continue;
		if (!Object.hasOwn(recA, key) && recB[key] !== undefined) return false;
	}
	return true;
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
		herderRuns: {},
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

export function isUnsupportedRequestError(error: unknown): boolean {
	return (
		error instanceof NodeRequestError &&
		(error.code === "unsupported" ||
			error.code === "unknown_method" ||
			error.code === "not_implemented" ||
			/unknown\s+(?:request|method)|unsupported/i.test(error.message))
	);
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
			return 0;
		}
		if (prompt.baselineEntryCount !== undefined && entries.length >= prompt.baselineEntryCount) {
			return prompt.baselineEntryCount;
		}
		return 0;
	};

	const startIndices = forAgent.map(startIndexOf);
	const minStart = Math.min(...startIndices);
	const newUserEntries: Array<{ idx: number; entryId: string; text: string }> = [];
	const newAssistantIndices: number[] = [];

	for (let i = minStart; i < entries.length; i++) {
		const entry = entries[i];
		if (!entry || ("oversized" in entry && entry.oversized === true)) continue;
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

function estimateValueBytes(value: unknown, depth = 0): number {
	if (value === null || value === undefined) return 8;
	if (typeof value === "string") return value.length * 2 + 16;
	if (typeof value === "number" || typeof value === "boolean") return 16;
	if (depth >= 5) return 64;
	if (Array.isArray(value)) {
		let total = 32;
		const limit = Math.min(value.length, 64);
		for (let i = 0; i < limit; i++) total += estimateValueBytes(value[i], depth + 1);
		if (value.length > limit) total += (value.length - limit) * 64;
		return total;
	}
	if (typeof value === "object") {
		let total = 48;
		for (const v of Object.values(value as Record<string, unknown>)) {
			total += estimateValueBytes(v, depth + 1);
		}
		return total;
	}
	return 16;
}

export function estimateLoadedEntriesBytes(loadedEntries: Record<string, string>): number {
	let bytes = 0;
	for (const text of Object.values(loadedEntries)) {
		bytes += text.length * 2 + 32;
	}
	return bytes;
}

export function estimateThreadBytes(thread: AgentThreadState): number {
	let bytes = estimateLoadedEntriesBytes(thread.loadedEntries);
	for (const entry of thread.entries) {
		bytes += estimateValueBytes(entry);
	}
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

export function normalizeSpeculativePath(path: string | undefined): string {
	return !path ? "" : path.length > 1 ? path.replace(/\/+$/, "") : path;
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
		projectKey,
		projectName,
		projectRoot,
		conversationTools,
		activeDescendants,
		botId,
		botPermissionMode,
		...rest
	} = info;
	const name = optTrimmed(rawName);
	const cleanSessionId = optSanitized(sessionId) ?? "";
	const cleanRootSessionId = optSanitized(rootSessionId) ?? cleanSessionId;
	const cleanContextUsage = parseAgentContextUsage(contextUsage);
	const cleanSessionModes = parseSessionModes(sessionModes);
	const cleanKind: AgentKind | undefined = isAgentKind(kind) ? kind : undefined;
	const isConv = cleanKind === "conversation";
	const isBot = cleanKind === "bot";
	const cleanBotId = isBot ? optTrimmed(botId) : undefined;
	const cleanBotPermissionMode = isBot && isBotPermissionMode(botPermissionMode) ? botPermissionMode : undefined;
	const cleanActiveDescendants = nonNegFinite(activeDescendants);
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
		...optStrings,
		...(cleanContextUsage ? { contextUsage: cleanContextUsage } : {}),
		...(cleanSessionModes !== undefined ? { sessionModes: cleanSessionModes } : {}),
		...(cleanKind ? { kind: cleanKind } : {}),
		...(isConv && isConversationTools(conversationTools) ? { conversationTools: { ...conversationTools } } : {}),
		...(cleanBotId ? { botId: cleanBotId } : {}),
		...(cleanBotPermissionMode ? { botPermissionMode: cleanBotPermissionMode } : {}),
		...(cleanActiveDescendants !== undefined ? { activeDescendants: Math.floor(cleanActiveDescendants) } : {}),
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
							return {
								id: sanitize(m.id),
								...(name !== undefined ? { name } : {}),
								...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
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

/** True iff `agent` belongs to the `Bot` domain (`docs/specs/BOTS.md`). */
export function isBotAgent(agent: Pick<AgentInfo, "kind"> | undefined): boolean {
	return agent?.kind === "bot";
}

/** True iff `view` is connected and advertises `capability` in `welcome.capabilities`. */
export function nodeHasCapability(view: Pick<NodeView, "link"> | undefined, capability: string): boolean {
	return view?.link.kind === "ready" && view.link.welcome.capabilities.includes(capability);
}

/** True iff `view` is connected and advertises `"conversation"` in `welcome.capabilities` (`RFC-008`). */
export function nodeSupportsConversation(view: Pick<NodeView, "link"> | undefined): boolean {
	return nodeHasCapability(view, "conversation");
}

/** True iff `view` is connected and advertises `"bot"` in `welcome.capabilities` (`docs/specs/BOTS.md`). */
export function nodeSupportsBot(view: Pick<NodeView, "link"> | undefined): boolean {
	return nodeHasCapability(view, "bot");
}

/** The node's order of checkouts: by name, case aside, then by path. */
export function compareCheckouts(a: Checkout, b: Checkout): number {
	const byName = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
	return byName || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/**
 * The bridge's status while its socket is open. A closed bridge's last status stays for its session (NODE.md, "Pane
 * status"), but its activities and model died with that pi.
 */
export function liveBridge(status: PaneView | undefined): BridgeStatus | undefined {
	return status?.bridgeConnected ? status.bridge : undefined;
}

/** A pane's name: the user's name for it, else its pi session's name, else its terminal title, else its program, else "Shell". */
export function paneLabel(terminal: TerminalInfo): string {
	return terminal.label || sanitize(terminal.status?.bridge?.session?.name) || terminal.title || terminal.argv[0] || "Shell";
}

/** A managed `AgentSession`'s display label. */
export function agentLabel(agent: AgentInfo): string {
	const name = sanitize(agent.name).trim();
	if (name) return name;
	if (agent.kind === "conversation") return "New conversation";
	if (agent.kind === "bot") return "Bot";
	const cwd = sanitize(agent.cwd);
	const folder = cwd.slice(cwd.lastIndexOf("/") + 1);
	return folder || sanitize(agent.model) || agent.agentId;
}

/** `path` with the node's home directory as `~`. */
export function homePath(path: string, home: string | undefined): string {
	if (!home || home === "/") return path;
	if (path === home) return "~";
	return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/**
 * Where the pane is now, for paths relative to it: pi's session cwd while its bridge is connected, else the shell's
 * directory from `term.cwd` (a `cd` changes it), else, from a daemon without `term.cwd`, where the terminal started.
 */
export async function paneCwd(request: NodeChannel["request"], terminal: TerminalInfo): Promise<string> {
	const started = paneSession(terminal).cwd;
	if (terminal.status?.bridgeConnected && terminal.status.bridge?.session) return started;
	if (terminal.exited) return started;
	try {
		const { cwd } = await request("term.cwd", { terminalId: terminal.terminalId });
		return cwd.startsWith("/") ? cwd : started;
	} catch {
		return started;
	}
}

/** What a pane's header shows of its pi session, cleaned for display; the terminal's cwd without a bridge. */
export function paneSession(terminal: TerminalInfo): PaneSessionView {
	const status = terminal.status;
	const session = status?.bridge?.session;
	const name = sanitize(session?.name);
	const model = sanitize(liveBridge(status)?.model);
	return {
		...(name ? { name } : {}),
		cwd: (session && sanitize(session.cwd)) || terminal.cwd,
		...(model ? { model } : {}),
		disconnected: Boolean(status?.bridge && !status.bridgeConnected && !terminal.exited),
	};
}
