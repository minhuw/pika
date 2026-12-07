/**
 * Live Agent View HUD telemetry aggregation, Service Tier forwarding, best-effort Relay chatroom
 * summaries, and throttled snapshot broadcasting for `agent-host` workers.
 */
import {
	sanitize,
	utf8Length,
	type AgentContextBreakdown,
	type AgentContextUsage,
	type AgentTelemetrySnapshot,
	type AgentToolHotspot,
	type AgentToolStatEntry,
	type AgentToolStats,
	type AgentTurnTelemetry,
	type AgentUsageTelemetry,
	type ServiceTier,
} from "@pika/protocol/protocol";

export const MAX_SPARKLINE_SAMPLES = 12;
export const MAX_TELEMETRY_TURNS = 16;
export const MAX_TOOL_HOTSPOTS = 6;
export const MAX_TOOL_STATS_BY_TOOL = 32;
export const MAX_CHATROOMS = 32;
export const DEFAULT_TELEMETRY_THROTTLE_MS = 250;
export const DEFAULT_SPARKLINE_INTERVAL_MS = 250;
const STREAM_RATE_WINDOW_MS = 2_000;
const MIN_LIVE_RATE_WINDOW_MS = 250;
const STREAM_RATE_EMA_TAU_MS = 500;
const MAX_STREAM_RATE_EMA_ALPHA = 0.45;
const MIN_FINAL_GEN_MS = 100;
const BUFFERED_FLUSH_TPS_THRESHOLD = 1_500;
const MAX_TOOL_SUMMARY_CHARS = 120;
const MAX_TURN_DETAIL_CHARS = 240;
const MAX_CHATROOM_SENDER_CHARS = 128;
const MAX_CHATROOM_PREVIEW_CHARS = 160;

// ---------------------------------------------------------------------------------------------------------------
// Service Tier support

export type ProviderServiceTierValue = "default" | "priority" | "flex";

/** Pi-ai provider APIs whose request options accept OpenAI-style `serviceTier` / `service_tier`. */
export const OPENAI_SERVICE_TIER_APIS = new Set([
	"openai-responses",
	"openai-codex-responses",
	"cliproxyapi-codex-responses",
	"azure-openai-responses",
]);

const SERVICE_TIER_TO_PROVIDER: Record<ServiceTier, ProviderServiceTierValue> = {
	standard: "default",
	fast: "priority",
	flex: "flex",
};

/** Maps a Pika `ServiceTier` to the provider wire value (`standard` → `default`, `fast` → `priority`, `flex` → `flex`). */
export function serviceTierToProviderValue(tier: ServiceTier): ProviderServiceTierValue {
	return SERVICE_TIER_TO_PROVIDER[tier];
}

/** Whether `model` uses an API that accepts OpenAI-style `service_tier` parameters. */
export function modelSupportsServiceTier(model: { api?: string } | undefined | null): boolean {
	return Boolean(model?.api && OPENAI_SERVICE_TIER_APIS.has(model.api));
}

export type ServiceTierStreamFn = (
	model: { api?: string } & Record<string, unknown>,
	context: unknown,
	options?: Record<string, unknown>,
) => unknown;

export interface ServiceTierSessionLike {
	setServiceTier?: (tier: ServiceTier) => unknown;
	agent?: {
		setServiceTier?: (tier: ServiceTier) => unknown;
		streamFunction?: ServiceTierStreamFn;
	};
}

const WRAPPED_STREAM_FNS = new WeakSet<ServiceTierStreamFn>();

/**
 * Installs a single non-stacking `streamFunction` wrapper on `session.agent` that forwards the
 * active `ServiceTier` for supported provider APIs while degrading gracefully on unsupported
 * models or older Pi builds.
 */
export function installServiceTierWrapper(
	session: ServiceTierSessionLike | undefined,
	getTier: () => ServiceTier | undefined,
): void {
	const agent = session?.agent;
	if (!agent || typeof agent.streamFunction !== "function") return;
	if (WRAPPED_STREAM_FNS.has(agent.streamFunction)) return;

	const base = agent.streamFunction;
	const wrapped: ServiceTierStreamFn = (model, context, options) => {
		const tier = getTier();
		if (!tier || tier === "standard" || !modelSupportsServiceTier(model)) {
			return base(model, context, options);
		}
		const providerTier = serviceTierToProviderValue(tier);
		const previousOnPayload =
			typeof options?.onPayload === "function"
				? (options.onPayload as (payload: unknown, payloadModel: unknown) => unknown)
				: undefined;
		return base(model, context, {
			...(options ?? {}),
			serviceTier: providerTier,
			onPayload: async (payload: unknown, payloadModel: unknown) => {
				const transformed = previousOnPayload ? await previousOnPayload(payload, payloadModel) : undefined;
				const finalPayload = transformed === undefined ? payload : transformed;
				if (!finalPayload || typeof finalPayload !== "object" || Array.isArray(finalPayload)) {
					return finalPayload;
				}
				return { ...(finalPayload as Record<string, unknown>), service_tier: providerTier };
			},
		});
	};
	WRAPPED_STREAM_FNS.add(wrapped);
	agent.streamFunction = wrapped;
}

/**
 * Applies `tier` to a live Pi `AgentSession` via native `setServiceTier` (when available) and the
 * `streamFunction` wrapper, swallowing any error on older Pi builds.
 */
export function forwardServiceTierToSession(
	session: ServiceTierSessionLike | undefined,
	tier: ServiceTier,
	getTier: () => ServiceTier | undefined = () => tier,
): void {
	if (!session) return;
	installServiceTierWrapper(session, getTier);
	try {
		const res =
			typeof session.setServiceTier === "function"
				? session.setServiceTier(tier)
				: typeof session.agent?.setServiceTier === "function"
					? session.agent.setServiceTier(tier)
					: undefined;
		void Promise.resolve(res).catch(() => {});
	} catch {
		// Older Pi builds or providers without native setServiceTier degrade gracefully.
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Usage, cost & formatting helpers

export interface ModelCostRatesLike {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface ModelCostLike extends ModelCostRatesLike {
	tiers?: readonly (ModelCostRatesLike & { inputTokensAbove: number })[];
}

interface RawUsageLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	reasoning?: number;
	totalTokens?: number;
	cost?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		total?: number;
	};
}

interface AssistantMessageLike {
	role?: string;
	content?: unknown;
	usage?: RawUsageLike;
	durationMs?: number;
	timestamp?: number;
}

function nonNegInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function nonNegFloat(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function roundUsd(value: number): number {
	if (!Number.isFinite(value) || value <= 0) return 0;
	return Math.round(value * 1_000_000) / 1_000_000;
}

function roundTps(value: number): number {
	if (!Number.isFinite(value) || value <= 0) return 0;
	return value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
}

function clampUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0 || text.length === 0) return "";
	if (utf8Length(text) <= maxBytes) return text;
	let out = "";
	let bytes = 0;
	for (const ch of text) {
		const chBytes = utf8Length(ch);
		if (bytes + chBytes > maxBytes) break;
		out += ch;
		bytes += chBytes;
	}
	return out;
}

function cleanText(raw: unknown, maxChars: number, maxBytes = maxChars): string {
	const cleaned = sanitize(raw).replace(/\s+/g, " ").trim();
	if (!cleaned) return "";
	const charClamped = cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(1, maxChars - 1))}…` : cleaned;
	return clampUtf8(charClamped, maxBytes);
}

/** Normalizes a Relay / workspace chatroom name to match `AgentChatroomSummary.room` (`<= 256` UTF-8 bytes). */
export function normalizeChatroomName(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const stripped = sanitize(raw).replace(/\s+/g, " ").trim().replace(/^#+/, "").trim();
	if (!stripped) return undefined;
	const clamped = clampUtf8(stripped, 256).trim();
	return clamped.length > 0 ? clamped : undefined;
}

function fmtSeconds(ms: number): string {
	const sec = Math.max(0, ms) / 1000;
	if (sec < 1) return `${sec.toFixed(2)}s`;
	if (sec < 10) return `${sec.toFixed(1)}s`;
	return `${Math.round(sec)}s`;
}

function fmtTokensShort(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return `${Math.round(tokens)}`;
}

function fmtCostShort(usd: number): string {
	if (usd >= 10) return `$${usd.toFixed(1).replace(/\.0$/, "")}`;
	if (usd < 0.01) return `$${usd.toFixed(4)}`;
	return `$${usd.toFixed(2)}`;
}

function resolveModelCostRates(cost: ModelCostLike | undefined, totalInputTokens: number): ModelCostRatesLike | undefined {
	if (!cost) return undefined;
	let rates: ModelCostRatesLike = cost;
	let matchedThreshold = -1;
	for (const tier of cost.tiers ?? []) {
		if (totalInputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
			rates = tier;
			matchedThreshold = tier.inputTokensAbove;
		}
	}
	return rates;
}

function countThinkingCharsInContent(content: unknown): number {
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as { type?: unknown; thinking?: unknown; text?: unknown };
		if (rec.type === "thinking") {
			if (typeof rec.thinking === "string") chars += rec.thinking.length;
			else if (typeof rec.text === "string") chars += rec.text.length;
		}
	}
	return chars;
}

/** Extracts a concise, sanitized single-line summary of a tool call's primary argument. */
export function summarizeToolArgs(toolName: string, args: unknown): string {
	if (typeof args === "string") return cleanText(args, MAX_TOOL_SUMMARY_CHARS);
	if (!args || typeof args !== "object" || Array.isArray(args)) return "";
	const rec = args as Record<string, unknown>;
	const lower = toolName.toLowerCase();

	const pickString = (...keys: string[]): string => {
		for (const key of keys) {
			if (typeof rec[key] === "string" && rec[key]!.trim().length > 0) {
				return cleanText(rec[key], MAX_TOOL_SUMMARY_CHARS);
			}
		}
		return "";
	};

	if (lower === "bash" || lower === "powershell" || lower.startsWith("process_")) {
		const cmd = pickString("command", "cmd", "script", "id", "name");
		if (cmd) return cmd;
	}
	if (lower === "read" || lower === "edit" || lower === "write" || lower === "ls") {
		const file = pickString("path", "file_path", "filePath", "target");
		if (file) return file;
	}
	if (lower.includes("grep") || lower.includes("find") || lower.includes("search")) {
		const pat = pickString("pattern", "query", "glob");
		const dir = pickString("path", "dir", "cwd");
		if (pat && dir) return cleanText(`${pat} in ${dir}`, MAX_TOOL_SUMMARY_CHARS);
		if (pat) return pat;
		if (dir) return dir;
	}
	if (lower.startsWith("relay_")) {
		const target = pickString("room", "to", "target", "sessionId");
		if (target) return target;
	}
	if (lower === "agent" || lower.includes("subagent")) {
		const desc = pickString("description", "agent", "subagent_type", "prompt");
		if (desc) return desc;
	}
	const common = pickString("path", "file_path", "command", "pattern", "query", "url", "room", "description", "name", "title", "id");
	if (common) return common;

	for (const value of Object.values(rec)) {
		if (typeof value === "string" && value.trim().length > 0) {
			return cleanText(value, MAX_TOOL_SUMMARY_CHARS);
		}
	}
	try {
		const raw = JSON.stringify(rec);
		if (raw && raw !== "{}") return cleanText(raw, MAX_TOOL_SUMMARY_CHARS);
	} catch {
		// Unserializable tool args fall back to empty summary.
	}
	return "";
}

const IMAGE_TOKEN_ESTIMATE = 1_000;
const TOOL_DEF_OVERHEAD_BYTES = 48;
const TOOL_CALL_OVERHEAD_BYTES = 32;

export interface SessionContextComposition {
	systemPrompt: number;
	toolDefinitions: number;
	userMessages: number;
	assistantText: number;
	toolCalls: number;
	toolResults: number;
	thinking: number;
}

const TOOL_LIST_TOKEN_CACHE = new WeakMap<readonly unknown[], number>();
const TOOL_DEF_TOKEN_CACHE = new WeakMap<object, number>();
const MESSAGE_COMPOSITION_CACHE = new WeakMap<object, SessionContextComposition>();

function estimateUtf8Tokens(text: string): number {
	return text.length > 0 ? Math.round(utf8Length(text) / 4) : 0;
}

function safeJsonByteLength(value: unknown): number {
	if (value === undefined || value === null) return 0;
	if (typeof value === "string") return utf8Length(value);
	try {
		const raw = JSON.stringify(value);
		return typeof raw === "string" ? utf8Length(raw) : 0;
	} catch {
		return 0;
	}
}

function estimateSingleToolDefTokens(tool: unknown): number {
	if (!tool || typeof tool !== "object") return 0;
	const cached = TOOL_DEF_TOKEN_CACHE.get(tool);
	if (cached !== undefined) return cached;
	const rec = tool as { name?: unknown; description?: unknown; parameters?: unknown; inputSchema?: unknown };
	let bytes = TOOL_DEF_OVERHEAD_BYTES;
	if (typeof rec.name === "string") bytes += utf8Length(rec.name);
	if (typeof rec.description === "string") bytes += utf8Length(rec.description);
	if (rec.parameters !== undefined) bytes += safeJsonByteLength(rec.parameters);
	else if (rec.inputSchema !== undefined) bytes += safeJsonByteLength(rec.inputSchema);
	const tokens = Math.max(1, Math.round(bytes / 4));
	TOOL_DEF_TOKEN_CACHE.set(tool, tokens);
	return tokens;
}

function estimateToolListTokens(tools: readonly unknown[] | undefined): number {
	if (!Array.isArray(tools) || tools.length === 0) return 0;
	const cached = TOOL_LIST_TOKEN_CACHE.get(tools);
	if (cached !== undefined) return cached;
	let total = 0;
	for (const tool of tools) {
		total += estimateSingleToolDefTokens(tool);
	}
	TOOL_LIST_TOKEN_CACHE.set(tools, total);
	return total;
}

function measureContentTokens(content: unknown): { textTokens: number; imageTokens: number } {
	if (typeof content === "string") {
		return { textTokens: estimateUtf8Tokens(content), imageTokens: 0 };
	}
	if (!Array.isArray(content)) return { textTokens: 0, imageTokens: 0 };
	let bytes = 0;
	let imageTokens = 0;
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const rec = part as { type?: unknown; text?: unknown; thinking?: unknown; data?: unknown };
		if (rec.type === "image") {
			imageTokens += IMAGE_TOKEN_ESTIMATE;
		} else if (typeof rec.text === "string") {
			bytes += utf8Length(rec.text);
		} else if (typeof rec.thinking === "string") {
			bytes += utf8Length(rec.thinking);
		}
	}
	return { textTokens: bytes > 0 ? Math.round(bytes / 4) : 0, imageTokens };
}

function estimateMessageComposition(msg: unknown): SessionContextComposition {
	const out: SessionContextComposition = {
		systemPrompt: 0,
		toolDefinitions: 0,
		userMessages: 0,
		assistantText: 0,
		toolCalls: 0,
		toolResults: 0,
		thinking: 0,
	};
	if (!msg || typeof msg !== "object") return out;
	const rec = msg as {
		role?: unknown;
		content?: unknown;
		summary?: unknown;
		output?: unknown;
		command?: unknown;
		sections?: Record<string, unknown>;
	};
	const role = typeof rec.role === "string" ? rec.role : "";

	if (role === "system") {
		const { textTokens } = measureContentTokens(rec.content);
		out.systemPrompt += textTokens;
		if (rec.sections && typeof rec.sections === "object") {
			let secBytes = 0;
			for (const val of Object.values(rec.sections)) {
				if (typeof val === "string") secBytes += utf8Length(val);
			}
			out.systemPrompt += Math.round(secBytes / 4);
		}
		return out;
	}

	if (role === "user" || role === "compactionSummary" || role === "branchSummary" || role === "custom") {
		const { textTokens, imageTokens } = measureContentTokens(rec.content);
		out.userMessages += textTokens + imageTokens;
		if (typeof rec.summary === "string") out.userMessages += estimateUtf8Tokens(rec.summary);
		return out;
	}

	if (role === "toolResult" || role === "bashExecution") {
		const { textTokens, imageTokens } = measureContentTokens(rec.content);
		out.toolResults += textTokens + imageTokens;
		if (typeof rec.command === "string") out.toolResults += estimateUtf8Tokens(rec.command);
		if (typeof rec.output === "string") out.toolResults += estimateUtf8Tokens(rec.output);
		return out;
	}

	if (role === "assistant") {
		if (typeof rec.content === "string") {
			out.assistantText += estimateUtf8Tokens(rec.content);
			return out;
		}
		if (Array.isArray(rec.content)) {
			let textBytes = 0;
			let thinkBytes = 0;
			let callBytes = 0;
			for (const part of rec.content) {
				if (!part || typeof part !== "object") continue;
				const block = part as { type?: unknown; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown };
				if (block.type === "thinking") {
					if (typeof block.thinking === "string") thinkBytes += utf8Length(block.thinking);
					else if (typeof block.text === "string") thinkBytes += utf8Length(block.text);
				} else if (block.type === "toolCall") {
					callBytes += TOOL_CALL_OVERHEAD_BYTES;
					if (typeof block.name === "string") callBytes += utf8Length(block.name);
					if (block.arguments !== undefined) callBytes += safeJsonByteLength(block.arguments);
				} else if (block.type === "image") {
					out.assistantText += IMAGE_TOKEN_ESTIMATE;
				} else if (typeof block.text === "string") {
					textBytes += utf8Length(block.text);
				}
			}
			if (textBytes > 0) out.assistantText += Math.round(textBytes / 4);
			if (thinkBytes > 0) out.thinking += Math.round(thinkBytes / 4);
			if (callBytes > 0) out.toolCalls += Math.round(callBytes / 4);
		}
	}
	return out;
}

/**
 * Estimates Magpie-style semantic context-window composition (`systemPrompt`, `toolDefinitions`,
 * `userMessages`, `assistantText`, `toolCalls`, `toolResults`, `thinking`) from a live `AgentSession`
 * without I/O, using WeakMap caching for tool schemas and settled messages.
 */
export function estimateSessionContextComposition(session: unknown): SessionContextComposition | undefined {
	if (!session || typeof session !== "object") return undefined;
	const s = session as {
		systemPrompt?: unknown;
		messages?: readonly unknown[];
		getActiveToolNames?: () => string[];
		getAllTools?: () => readonly unknown[];
		agent?: {
			state?: {
				systemPrompt?: unknown;
				tools?: readonly unknown[];
				messages?: readonly unknown[];
			};
		};
	};

	const totals: SessionContextComposition = {
		systemPrompt: 0,
		toolDefinitions: 0,
		userMessages: 0,
		assistantText: 0,
		toolCalls: 0,
		toolResults: 0,
		thinking: 0,
	};

	// 1. System prompt
	if (typeof s.systemPrompt === "string") {
		totals.systemPrompt = estimateUtf8Tokens(s.systemPrompt);
	} else if (typeof s.agent?.state?.systemPrompt === "string") {
		totals.systemPrompt = estimateUtf8Tokens(s.agent.state.systemPrompt);
	}

	// 2. Active declared tool definitions
	if (Array.isArray(s.agent?.state?.tools)) {
		totals.toolDefinitions = estimateToolListTokens(s.agent.state.tools);
	} else if (typeof s.getAllTools === "function") {
		try {
			const allTools = s.getAllTools();
			if (Array.isArray(allTools) && allTools.length > 0) {
				const activeNames = typeof s.getActiveToolNames === "function" ? new Set(s.getActiveToolNames()) : undefined;
				let toolTokens = 0;
				for (const tool of allTools) {
					const name = tool && typeof tool === "object" ? (tool as { name?: unknown }).name : undefined;
					if (activeNames && (typeof name !== "string" || !activeNames.has(name))) continue;
					toolTokens += estimateSingleToolDefTokens(tool);
				}
				totals.toolDefinitions = toolTokens;
			}
		} catch {
			// Best-effort tool estimation degrades gracefully if session is mid-teardown.
		}
	}

	// 3. Active context messages (cache settled messages; always re-measure the tail message in case it mutates live)
	const messages = Array.isArray(s.agent?.state?.messages)
		? s.agent.state.messages
		: Array.isArray(s.messages)
			? s.messages
			: undefined;
	if (messages && messages.length > 0) {
		const hadExplicitSystem = totals.systemPrompt > 0;
		const lastIdx = messages.length - 1;
		for (let i = 0; i < messages.length; i++) {
			const msg = messages[i];
			if (!msg || typeof msg !== "object") continue;
			let est: SessionContextComposition;
			if (i < lastIdx) {
				const cached = MESSAGE_COMPOSITION_CACHE.get(msg);
				if (cached) {
					est = cached;
				} else {
					est = estimateMessageComposition(msg);
					MESSAGE_COMPOSITION_CACHE.set(msg, est);
				}
			} else {
				est = estimateMessageComposition(msg);
			}
			if (!hadExplicitSystem) totals.systemPrompt += est.systemPrompt;
			totals.userMessages += est.userMessages;
			totals.assistantText += est.assistantText;
			totals.toolCalls += est.toolCalls;
			totals.toolResults += est.toolResults;
			totals.thinking += est.thinking;
		}
	}

	const rawSum =
		totals.systemPrompt +
		totals.toolDefinitions +
		totals.userMessages +
		totals.assistantText +
		totals.toolCalls +
		totals.toolResults +
		totals.thinking;
	return rawSum > 0 ? totals : undefined;
}

const MODEL_CONTEXT_WINDOW_SUFFIX_RE = /@(\d+(?:\.\d+)?)([km])(?:\b|[^a-z0-9])/i;

/** Infers an explicit context-window size from model IDs carrying an `@500k` / `@1m` suffix. */
export function inferContextWindowFromModelId(modelId?: string): number | undefined {
	if (typeof modelId !== "string" || !modelId) return undefined;
	const match = MODEL_CONTEXT_WINDOW_SUFFIX_RE.exec(modelId);
	if (!match?.[1] || !match[2]) return undefined;
	const num = Number(match[1]);
	if (!Number.isFinite(num) || num <= 0) return undefined;
	const mult = match[2].toLowerCase() === "m" ? 1_000_000 : 1_000;
	return Math.round(num * mult);
}

/**
 * Estimates Magpie-style semantic context-window composition directly from persisted JSONL branch entries
 * (without waking an `AgentSession` worker), honoring the latest `compaction` boundary and the latest
 * `pi-extensions.context-snapshot` (`sections` + `tools`).
 */
export function estimateBranchContextComposition(
	entries: readonly unknown[],
): { composition?: SessionContextComposition; systemTokens: number } {
	const totals: SessionContextComposition = {
		systemPrompt: 0,
		toolDefinitions: 0,
		userMessages: 0,
		assistantText: 0,
		toolCalls: 0,
		toolResults: 0,
		thinking: 0,
	};

	let latestCompactionIdx = -1;
	let latestCompactionFirstKeptId: string | undefined;
	let latestCompactionSummary: string | undefined;
	let latestSnapshot: { sections?: Record<string, unknown>; tools?: readonly unknown[] } | undefined;

	for (let i = 0; i < entries.length; i++) {
		const raw = entries[i];
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as {
			type?: unknown;
			customType?: unknown;
			data?: unknown;
			summary?: unknown;
			firstKeptEntryId?: unknown;
		};
		if (entry.type === "compaction") {
			latestCompactionIdx = i;
			latestCompactionFirstKeptId = typeof entry.firstKeptEntryId === "string" && entry.firstKeptEntryId ? entry.firstKeptEntryId : undefined;
			latestCompactionSummary = typeof entry.summary === "string" && entry.summary.trim() ? entry.summary : undefined;
		} else if (
			entry.type === "custom" &&
			entry.customType === "pi-extensions.context-snapshot" &&
			entry.data &&
			typeof entry.data === "object"
		) {
			latestSnapshot = entry.data as { sections?: Record<string, unknown>; tools?: readonly unknown[] };
		}
	}

	if (latestSnapshot) {
		if (latestSnapshot.sections && typeof latestSnapshot.sections === "object") {
			let secBytes = 0;
			for (const val of Object.values(latestSnapshot.sections)) {
				if (typeof val === "string") secBytes += utf8Length(val);
			}
			if (secBytes > 0) totals.systemPrompt += Math.round(secBytes / 4);
		}
		if (Array.isArray(latestSnapshot.tools) && latestSnapshot.tools.length > 0) {
			totals.toolDefinitions += estimateToolListTokens(latestSnapshot.tools);
		}
	}

	let startIdx = 0;
	if (latestCompactionIdx >= 0) {
		if (latestCompactionSummary) {
			totals.userMessages += estimateUtf8Tokens(latestCompactionSummary);
		}
		startIdx = latestCompactionIdx + 1;
		if (latestCompactionFirstKeptId) {
			const keptIdx = entries.findIndex(
				(item) => item && typeof item === "object" && (item as { id?: unknown }).id === latestCompactionFirstKeptId,
			);
			if (keptIdx >= 0 && keptIdx < latestCompactionIdx) {
				startIdx = keptIdx;
			}
		}
	}

	const hadSnapshotSystem = totals.systemPrompt > 0;
	for (let i = startIdx; i < entries.length; i++) {
		if (i === latestCompactionIdx) continue;
		const raw = entries[i];
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as {
			type?: unknown;
			oversized?: unknown;
			byteLength?: unknown;
			message?: unknown;
			summary?: unknown;
			content?: unknown;
		};
		if (entry.oversized === true && typeof entry.byteLength === "number" && Number.isFinite(entry.byteLength) && entry.byteLength > 0) {
			if (entry.type === "message") {
				totals.toolResults += Math.round(entry.byteLength / 4);
			}
			continue;
		}
		if (entry.type === "message" && entry.message && typeof entry.message === "object") {
			const est = estimateMessageComposition(entry.message);
			if (!hadSnapshotSystem) totals.systemPrompt += est.systemPrompt;
			totals.userMessages += est.userMessages;
			totals.assistantText += est.assistantText;
			totals.toolCalls += est.toolCalls;
			totals.toolResults += est.toolResults;
			totals.thinking += est.thinking;
		} else if (entry.type === "branch_summary" && typeof entry.summary === "string") {
			totals.userMessages += estimateUtf8Tokens(entry.summary);
		} else if (entry.type === "custom_message" && entry.content !== undefined) {
			const { textTokens, imageTokens } = measureContentTokens(entry.content);
			totals.userMessages += textTokens + imageTokens;
		}
	}

	const systemTokens = totals.systemPrompt + totals.toolDefinitions;
	const rawSum =
		totals.systemPrompt +
		totals.toolDefinitions +
		totals.userMessages +
		totals.assistantText +
		totals.toolCalls +
		totals.toolResults +
		totals.thinking;
	return {
		...(rawSum > 0 ? { composition: totals } : {}),
		systemTokens,
	};
}

const COMPOSITION_KEYS = [
	"systemPrompt",
	"toolDefinitions",
	"userMessages",
	"assistantText",
	"toolCalls",
	"toolResults",
	"thinking",
] as const satisfies readonly (keyof SessionContextComposition)[];

function normalizeSemanticComposition(raw: SessionContextComposition, targetTotal: number): SessionContextComposition {
	const out: SessionContextComposition = {
		systemPrompt: 0,
		toolDefinitions: 0,
		userMessages: 0,
		assistantText: 0,
		toolCalls: 0,
		toolResults: 0,
		thinking: 0,
	};
	const target = nonNegInt(targetTotal);
	if (target <= 0) return out;
	let rawSum = 0;
	for (const key of COMPOSITION_KEYS) {
		rawSum += nonNegInt(raw[key]);
	}
	if (rawSum <= 0) return out;

	let scaledSum = 0;
	let maxKey: keyof SessionContextComposition = "systemPrompt";
	let maxVal = -1;
	for (const key of COMPOSITION_KEYS) {
		const v = nonNegInt(raw[key]);
		const scaled = v > 0 ? Math.round((v / rawSum) * target) : 0;
		out[key] = scaled;
		scaledSum += scaled;
		if (v > maxVal) {
			maxVal = v;
			maxKey = key;
		}
	}
	const diff = target - scaledSum;
	if (diff !== 0) {
		out[maxKey] = Math.max(0, out[maxKey] + diff);
	}
	return out;
}

/** Estimates system prompt + tool declaration tokens from a live `AgentSession` without I/O. */
export function estimateSessionSystemTokens(session: unknown): number {
	if (!session || typeof session !== "object") return 0;
	const s = session as {
		systemPrompt?: unknown;
		agent?: { state?: { systemPrompt?: unknown; messages?: readonly unknown[] } };
	};
	let chars = 0;
	if (typeof s.systemPrompt === "string") {
		chars += s.systemPrompt.length;
	} else if (typeof s.agent?.state?.systemPrompt === "string") {
		chars += s.agent.state.systemPrompt.length;
	}
	if (chars === 0 && Array.isArray(s.agent?.state?.messages)) {
		for (const msg of s.agent.state.messages) {
			if (!msg || typeof msg !== "object" || (msg as { role?: unknown }).role !== "system") continue;
			const content = (msg as { content?: unknown }).content;
			if (typeof content === "string") {
				chars += content.length;
			} else if (Array.isArray(content)) {
				for (const part of content) {
					if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
						chars += (part as { text: string }).text.length;
					}
				}
			}
			const sections = (msg as { sections?: Record<string, unknown> }).sections;
			if (sections && typeof sections === "object") {
				for (const val of Object.values(sections)) {
					if (typeof val === "string") chars += val.length;
				}
			}
		}
	}
	return chars > 0 ? Math.round(chars / 4) : 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Live telemetry tracker

interface ActiveToolCall {
	callId: string;
	name: string;
	startedAt: number;
	summary: string;
	turnIndex: number;
}

interface ActiveTurnState {
	id: string;
	turnIndex: number;
	startedAt: number;
	firstTokenAt?: number;
	streamAnchorAt?: number;
	ttftMs: number;
	thinkingStartedAt?: number;
	thinkingMs: number;
	outputStartedAt?: number;
	outputMs: number;
	toolMs: number;
	activeToolCount: number;
	toolIntervalStartedAt?: number;
	toolIntervalMaxDurationMs: number;
	toolCount: number;
	toolNames: string[];
	thinkingChars: number;
	outputChars: number;
	thinkingTokens?: number;
	outputTokens?: number;
	tokensPerSec?: number;
	costUsd?: number;
	usageFinalized: boolean;
}

interface InternalToolStat {
	name: string;
	calls: number;
	errors: number;
	totalMs: number;
}

interface InternalChatroomState {
	room: string;
	unread: number;
	peerCount: number;
	lastSender?: string;
	lastPreview?: string;
	lastAt?: number;
	isRep?: boolean;
}

export interface TelemetryContextInfo {
	contextUsage?: AgentContextUsage;
	contextWindow?: number;
	systemTokens?: number;
	composition?: SessionContextComposition;
}

export interface TelemetryTrackerOptions {
	now?: () => number;
	sparklineIntervalMs?: number;
	modelCostProvider?: () => ModelCostLike | undefined;
	contextProvider?: () => TelemetryContextInfo;
	sessionIdProvider?: () => string | undefined;
}

export interface TelemetryEventInput {
	type: string;
	message?: unknown;
	messages?: readonly unknown[];
	assistantMessageEvent?: {
		type?: string;
		delta?: string;
		contentIndex?: number;
		content?: string;
		message?: unknown;
		error?: unknown;
		partial?: unknown;
	};
	/** Also supports projected wire-format `message_update` events. */
	kind?: string;
	delta?: string;
	toolCallId?: string;
	toolName?: string;
	args?: unknown;
	isError?: boolean;
	durationMs?: number;
}

export interface TelemetryEventOutcome {
	durationMs?: number;
	isBarrier: boolean;
	changed: boolean;
}

export class AgentTelemetryTracker {
	#now: () => number;
	#sparklineIntervalMs: number;
	#modelCostProvider: () => ModelCostLike | undefined;
	#contextProvider: () => TelemetryContextInfo;
	#sessionIdProvider: () => string | undefined;

	#turnCounter = 0;
	#currentTurn: ActiveTurnState | undefined;
	#completedTurns: AgentTurnTelemetry[] = [];

	#tokensPerSec: number | undefined;
	#turnSmoothedTps: number | undefined;
	#prevSmoothedTps: number | undefined;
	#lastRateAt: number | undefined;
	#lastRateDtMs = 0;
	#ttftMs: number | undefined;
	#sparkline: number[] = [];
	#lastSparkAt = -Infinity;
	#streamSamples: Array<{ at: number; tokens: number }> = [];

	#usage = {
		input: 0,
		output: 0,
		thinking: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		costUsd: 0,
		cacheSavedUsd: 0,
		hasUsage: false,
		hasCost: false,
	};

	#latestRequestUsage = {
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		thinking: 0,
		output: 0,
		hasData: false,
	};

	#activeTools = new Map<string, ActiveToolCall>();
	#toolTotalCalls = 0;
	#toolErrorCount = 0;
	#toolTotalDurationMs = 0;
	#byTool = new Map<string, InternalToolStat>();
	#hotspots: AgentToolHotspot[] = [];

	#chatrooms = new Map<string, InternalChatroomState>();

	constructor(options: TelemetryTrackerOptions = {}) {
		this.#now = options.now ?? (() => Date.now());
		this.#sparklineIntervalMs = options.sparklineIntervalMs ?? DEFAULT_SPARKLINE_INTERVAL_MS;
		this.#modelCostProvider = options.modelCostProvider ?? (() => undefined);
		this.#contextProvider = options.contextProvider ?? (() => ({}));
		this.#sessionIdProvider = options.sessionIdProvider ?? (() => undefined);
	}

	reset(options: { preserveChatrooms?: boolean } = {}): void {
		this.#turnCounter = 0;
		this.#currentTurn = undefined;
		this.#completedTurns = [];
		this.#tokensPerSec = undefined;
		this.#turnSmoothedTps = undefined;
		this.#prevSmoothedTps = undefined;
		this.#lastRateAt = undefined;
		this.#lastRateDtMs = 0;
		this.#ttftMs = undefined;
		this.#sparkline = [];
		this.#lastSparkAt = -Infinity;
		this.#streamSamples = [];
		this.#usage = {
			input: 0,
			output: 0,
			thinking: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			costUsd: 0,
			cacheSavedUsd: 0,
			hasUsage: false,
			hasCost: false,
		};
		this.#latestRequestUsage = {
			input: 0,
			cacheRead: 0,
			cacheWrite: 0,
			thinking: 0,
			output: 0,
			hasData: false,
		};
		this.#activeTools.clear();
		this.#toolTotalCalls = 0;
		this.#toolErrorCount = 0;
		this.#toolTotalDurationMs = 0;
		this.#byTool.clear();
		this.#hotspots = [];
		if (!options.preserveChatrooms) {
			this.#chatrooms.clear();
		}
	}

	/**
	 * Seeds cumulative usage, per-turn waterfall timings (`pi-extensions.timing`), tool execution stats,
	 * and latest context usage from persisted JSONL branch entries on resume/rebind or hibernated attach.
	 */
	seedFromEntries(entries: readonly unknown[], modelCost?: ModelCostLike): void {
		const effectiveCost = modelCost ?? this.#modelCostProvider();

		// Pass 1: index inline `pi-extensions.timing` entries by their `targetEntryId`.
		const timingsByTargetId = new Map<
			string,
			{ sentAt?: number; responseAt?: number; firstTokenAt?: number; firstToken?: string }
		>();
		for (const rawEntry of entries) {
			if (!rawEntry || typeof rawEntry !== "object") continue;
			const entry = rawEntry as { type?: unknown; customType?: unknown; data?: unknown };
			if (entry.type !== "custom" || entry.customType !== "pi-extensions.timing" || !entry.data || typeof entry.data !== "object") {
				continue;
			}
			const data = entry.data as {
				targetEntryId?: unknown;
				sentAt?: unknown;
				responseAt?: unknown;
				firstTokenAt?: unknown;
				firstToken?: unknown;
			};
			if (typeof data.targetEntryId !== "string" || !data.targetEntryId) continue;
			timingsByTargetId.set(data.targetEntryId, {
				...(typeof data.sentAt === "number" && Number.isFinite(data.sentAt) ? { sentAt: data.sentAt } : {}),
				...(typeof data.responseAt === "number" && Number.isFinite(data.responseAt) ? { responseAt: data.responseAt } : {}),
				...(typeof data.firstTokenAt === "number" && Number.isFinite(data.firstTokenAt) ? { firstTokenAt: data.firstTokenAt } : {}),
				...(typeof data.firstToken === "string" ? { firstToken: data.firstToken } : {}),
			});
		}

		interface SeededTurn {
			id: string;
			turnIndex: number;
			ttftMs: number;
			thinkingMs: number;
			outputMs: number;
			toolMs: number;
			tokensPerSec?: number;
			thinkingTokens: number;
			outputTokens: number;
			toolCount: number;
			toolNames: string[];
			costUsd?: number;
			lastToolResultAt?: number;
		}

		interface SeededPendingTool {
			callId: string;
			name: string;
			summary: string;
			turn: SeededTurn;
		}

		const seededTurns: SeededTurn[] = [];
		const pendingTools = new Map<string, SeededPendingTool>();
		let currentSeededTurn: SeededTurn | undefined;

		// Pass 2: walk chronological branch entries to reconstruct usage, turns, and tool completions.
		for (const rawEntry of entries) {
			if (!rawEntry || typeof rawEntry !== "object") continue;
			const entry = rawEntry as {
				id?: unknown;
				type?: unknown;
				timestamp?: unknown;
				message?: AssistantMessageLike & {
					toolCallId?: unknown;
					toolName?: unknown;
					isError?: unknown;
					timestamp?: unknown;
				};
			};
			if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
			const msg = entry.message;

			if (msg.role === "assistant") {
				const applied = this.#extractAndAccumulateUsage(msg, 0, effectiveCost);
				const entryId = typeof entry.id === "string" ? entry.id : undefined;
				const timing = entryId ? timingsByTargetId.get(entryId) : undefined;
				const entryEndAt = parseTimestampMs(entry.timestamp);
				const sentAt = timing?.sentAt ?? parseTimestampMs(msg.timestamp);
				const firstTokenAt = timing?.firstTokenAt ?? timing?.responseAt;

				// Extract any declared tool calls in this assistant message.
				const callBlocks: Array<{ callId: string; name: string; summary: string }> = [];
				if (Array.isArray(msg.content)) {
					for (const part of msg.content) {
						if (!part || typeof part !== "object") continue;
						const block = part as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
						if (block.type !== "toolCall") continue;
						const callId =
							typeof block.id === "string" && block.id.length > 0 ? block.id : `seed-tc-${this.#toolTotalCalls + callBlocks.length + 1}`;
						const toolName = cleanText(block.name, 256) || "tool";
						callBlocks.push({ callId, name: toolName, summary: summarizeToolArgs(toolName, block.arguments) });
					}
				}

				if (!applied && callBlocks.length === 0) continue;

				const turnIndex = ++this.#turnCounter;
				let ttftMs = 0;
				let thinkingMs = 0;
				let outputMs = 0;
				let tokensPerSec: number | undefined;

				if (timing && sentAt !== undefined) {
					if (firstTokenAt !== undefined && firstTokenAt >= sentAt && firstTokenAt - sentAt <= 3_600_000) {
						ttftMs = Math.round(firstTokenAt - sentAt);
						if (ttftMs > 0) this.#ttftMs = ttftMs;
					}
					let genMs = 0;
					if (entryEndAt !== undefined) {
						if (firstTokenAt !== undefined && entryEndAt > firstTokenAt && entryEndAt - firstTokenAt <= 86_400_000) {
							genMs = Math.round(entryEndAt - firstTokenAt);
						} else if (entryEndAt > sentAt && entryEndAt - sentAt <= 86_400_000) {
							genMs = Math.max(0, Math.round(entryEndAt - sentAt - ttftMs));
						}
					}
					const thinkingTokens = applied?.thinkingTokens ?? 0;
					const outputTokens = applied?.outputTokens ?? 0;
					const totalGenTokens = thinkingTokens + outputTokens;
					if (genMs > 0) {
						if (thinkingTokens > 0 && outputTokens > 0) {
							const share = thinkingTokens / Math.max(1, totalGenTokens);
							thinkingMs = Math.round(genMs * share);
							outputMs = Math.max(0, genMs - thinkingMs);
						} else if (thinkingTokens > 0) {
							thinkingMs = genMs;
						} else {
							outputMs = genMs;
						}
						if (totalGenTokens > 0) {
							let effectiveGenMs = genMs;
							if (effectiveGenMs < MIN_FINAL_GEN_MS && (totalGenTokens * 1000) / effectiveGenMs > BUFFERED_FLUSH_TPS_THRESHOLD) {
								const wallMs = entryEndAt !== undefined && entryEndAt > sentAt ? Math.round(entryEndAt - sentAt) : effectiveGenMs;
								if (wallMs > effectiveGenMs) effectiveGenMs = wallMs;
							}
							const tps = roundTps((totalGenTokens * 1000) / effectiveGenMs);
							if (tps > 0) {
								tokensPerSec = tps;
								this.#tokensPerSec = tps;
								this.#sparkline.push(tps);
								if (this.#sparkline.length > MAX_SPARKLINE_SAMPLES) {
									this.#sparkline.shift();
								}
							}
						}
					}
				}

				const turn: SeededTurn = {
					id: `t${turnIndex}`,
					turnIndex,
					ttftMs,
					thinkingMs,
					outputMs,
					toolMs: 0,
					...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
					thinkingTokens: applied?.thinkingTokens ?? 0,
					outputTokens: applied?.outputTokens ?? 0,
					toolCount: callBlocks.length,
					toolNames: callBlocks.map((b) => b.name),
					...(applied?.costUsd !== undefined ? { costUsd: applied.costUsd } : {}),
					...(entryEndAt !== undefined ? { lastToolResultAt: entryEndAt } : {}),
				};
				seededTurns.push(turn);
				currentSeededTurn = turn;
				for (const call of callBlocks) {
					pendingTools.set(call.callId, { ...call, turn });
				}
				continue;
			}

			if (msg.role === "toolResult") {
				const rawCallId = typeof msg.toolCallId === "string" && msg.toolCallId.length > 0 ? msg.toolCallId : undefined;
				const pending = rawCallId ? pendingTools.get(rawCallId) : undefined;
				if (rawCallId && pending) pendingTools.delete(rawCallId);
				const ownerTurn = pending?.turn ?? currentSeededTurn;
				const toolName = cleanText(msg.toolName, 256) || pending?.name || "tool";
				const isError = msg.isError === true;
				const resultAt = parseTimestampMs(entry.timestamp) ?? parseTimestampMs(msg.timestamp);
				let durationMs = 0;
				if (
					ownerTurn &&
					resultAt !== undefined &&
					ownerTurn.lastToolResultAt !== undefined &&
					resultAt >= ownerTurn.lastToolResultAt &&
					resultAt - ownerTurn.lastToolResultAt <= 3_600_000
				) {
					durationMs = Math.round(resultAt - ownerTurn.lastToolResultAt);
					ownerTurn.lastToolResultAt = resultAt;
				}
				if (ownerTurn) {
					ownerTurn.toolMs += durationMs;
					if (!pending) {
						ownerTurn.toolCount += 1;
						ownerTurn.toolNames.push(toolName);
					}
				}
				this.#recordToolCompletion(
					rawCallId ?? `seed-tr-${this.#toolTotalCalls + 1}`,
					toolName,
					pending?.summary ?? "",
					durationMs,
					isError,
				);
			}
		}

		for (const turn of seededTurns) {
			const detailParts: string[] = [`Turn #${turn.turnIndex}`];
			if (turn.ttftMs > 0) detailParts.push(`TTFT ${fmtSeconds(turn.ttftMs)}`);
			if (turn.thinkingMs > 0 || turn.thinkingTokens > 0) {
				detailParts.push(
					`Thinking ${fmtSeconds(turn.thinkingMs)}${turn.thinkingTokens > 0 ? ` (${fmtTokensShort(turn.thinkingTokens)})` : ""}`,
				);
			}
			if (turn.outputMs > 0 || turn.outputTokens > 0) {
				detailParts.push(
					`Output ${fmtSeconds(turn.outputMs)}${turn.tokensPerSec ? ` (${turn.tokensPerSec} tok/s)` : ""}`,
				);
			}
			if (turn.toolCount > 0 || turn.toolMs > 0) {
				const uniqueNames = [...new Set(turn.toolNames)].slice(0, 2).join(" + ");
				detailParts.push(`Tools ${fmtSeconds(turn.toolMs)}${uniqueNames ? ` (${uniqueNames})` : ""}`);
			}
			if (turn.costUsd !== undefined && turn.costUsd > 0) {
				detailParts.push(fmtCostShort(turn.costUsd));
			}
			this.#completedTurns.push({
				id: turn.id,
				turnIndex: turn.turnIndex,
				ttftMs: turn.ttftMs,
				thinkingMs: turn.thinkingMs,
				outputMs: turn.outputMs,
				toolMs: turn.toolMs,
				...(turn.tokensPerSec !== undefined ? { tokensPerSec: turn.tokensPerSec } : {}),
				...(turn.thinkingTokens > 0 ? { thinkingTokens: turn.thinkingTokens } : {}),
				...(turn.outputTokens > 0 ? { outputTokens: turn.outputTokens } : {}),
				toolCount: turn.toolCount,
				...(turn.costUsd !== undefined ? { costUsd: roundUsd(turn.costUsd) } : {}),
				detail: cleanText(detailParts.join("  "), MAX_TURN_DETAIL_CHARS),
			});
		}
		if (this.#completedTurns.length > MAX_TELEMETRY_TURNS) {
			this.#completedTurns.splice(0, this.#completedTurns.length - MAX_TELEMETRY_TURNS);
		}
	}

	onEvent(event: TelemetryEventInput): TelemetryEventOutcome {
		if (!event || typeof event.type !== "string") {
			return { isBarrier: false, changed: false };
		}
		const now = this.#now();

		switch (event.type) {
			case "turn_start": {
				if (this.#currentTurn) {
					this.#finalizeCurrentTurn(now);
				}
				this.#startTurn(now);
				return { isBarrier: true, changed: true };
			}
			case "message_start": {
				const msg = event.message as AssistantMessageLike | undefined;
				if (msg?.role === "assistant" && !this.#currentTurn) {
					this.#startTurn(now);
					return { isBarrier: false, changed: true };
				}
				return { isBarrier: false, changed: false };
			}
			case "message_update": {
				const changed = this.#handleMessageUpdate(event, now);
				return { isBarrier: false, changed };
			}
			case "tool_execution_start": {
				const callId = typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? event.toolCallId : `tc-${now}-${this.#toolTotalCalls + 1}`;
				const toolName = cleanText(event.toolName, 256) || "tool";
				const turn = this.#currentTurn ?? this.#startTurn(now);
				this.#closeGenerationPhases(turn, now);
				this.#streamSamples = [];
				turn.streamAnchorAt = undefined;
				if (turn.activeToolCount === 0) {
					turn.toolIntervalStartedAt = now;
					turn.toolIntervalMaxDurationMs = 0;
				}
				turn.activeToolCount++;
				turn.toolCount++;
				turn.toolNames.push(toolName);
				this.#activeTools.set(callId, {
					callId,
					name: toolName,
					startedAt: now,
					summary: summarizeToolArgs(toolName, event.args),
					turnIndex: turn.turnIndex,
				});
				return { isBarrier: true, changed: true };
			}
			case "tool_execution_end": {
				const callId = typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? event.toolCallId : `tc-${now}-${this.#toolTotalCalls + 1}`;
				const active = this.#activeTools.get(callId);
				if (active) this.#activeTools.delete(callId);
				const toolName = cleanText(event.toolName, 256) || active?.name || "tool";
				const isError = event.isError === true;
				const durationMs =
					typeof event.durationMs === "number" && Number.isFinite(event.durationMs) && event.durationMs >= 0
						? Math.round(event.durationMs)
						: active
							? Math.max(0, Math.round(now - active.startedAt))
							: 0;

				const turn = this.#currentTurn;
				if (turn) {
					if (durationMs > turn.toolIntervalMaxDurationMs) {
						turn.toolIntervalMaxDurationMs = durationMs;
					}
					if (turn.activeToolCount > 0) {
						turn.activeToolCount--;
						if (turn.activeToolCount === 0) {
							const wallDelta = turn.toolIntervalStartedAt !== undefined ? Math.max(0, Math.round(now - turn.toolIntervalStartedAt)) : 0;
							turn.toolMs += Math.max(wallDelta, turn.toolIntervalMaxDurationMs);
							turn.toolIntervalStartedAt = undefined;
							turn.toolIntervalMaxDurationMs = 0;
						}
					} else {
						turn.toolMs += durationMs;
					}
				}

				this.#recordToolCompletion(callId, toolName, active?.summary ?? "", durationMs, isError);
				return { durationMs, isBarrier: true, changed: true };
			}
			case "message_end": {
				const msg = event.message as AssistantMessageLike | undefined;
				if (msg?.role === "assistant") {
					const turn = this.#currentTurn;
					if (turn) {
						this.#closeGenerationPhases(turn, now);
						if (!turn.usageFinalized) {
							this.#applyTurnMessageUsage(turn, msg, now);
						}
						return { isBarrier: true, changed: true };
					}
					// Out-of-turn assistant message still updates cumulative usage.
					if (this.#extractAndAccumulateUsage(msg, 0, this.#modelCostProvider())) {
						return { isBarrier: true, changed: true };
					}
				}
				return { isBarrier: false, changed: false };
			}
			case "turn_end": {
				const msg = event.message as AssistantMessageLike | undefined;
				if (this.#currentTurn) {
					if (msg?.role === "assistant" && !this.#currentTurn.usageFinalized) {
						this.#applyTurnMessageUsage(this.#currentTurn, msg, now);
					}
					this.#finalizeCurrentTurn(now);
					return { isBarrier: true, changed: true };
				}
				if (msg?.role === "assistant" && this.#extractAndAccumulateUsage(msg, 0, this.#modelCostProvider())) {
					return { isBarrier: true, changed: true };
				}
				return { isBarrier: true, changed: false };
			}
			case "agent_end":
			case "agent_settled": {
				if (this.#currentTurn) {
					if (!this.#currentTurn.usageFinalized && Array.isArray(event.messages)) {
						for (let i = event.messages.length - 1; i >= 0; i--) {
							const candidate = event.messages[i] as AssistantMessageLike | undefined;
							if (candidate?.role === "assistant") {
								this.#applyTurnMessageUsage(this.#currentTurn, candidate, now);
								break;
							}
						}
					}
					this.#finalizeCurrentTurn(now);
					return { isBarrier: true, changed: true };
				}
				return { isBarrier: true, changed: false };
			}
			case "compaction_end": {
				return { isBarrier: true, changed: true };
			}
			default:
				return { isBarrier: false, changed: false };
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Relay chatroom ingestion (best-effort, non-blocking)

	ingestRelayRooms(rooms: readonly unknown[], selfSessionId = this.#sessionIdProvider()): boolean {
		if (!Array.isArray(rooms)) return false;
		const seen = new Set<string>();
		let changed = false;
		for (const item of rooms) {
			const parsed = this.#parseRelayRoomObject(item, selfSessionId);
			if (!parsed) continue;
			seen.add(parsed.room);
			const prev = this.#chatrooms.get(parsed.room);
			const next: InternalChatroomState = {
				room: parsed.room,
				unread: prev?.unread ?? 0,
				peerCount: parsed.peerCount,
				...(parsed.lastSender ? { lastSender: parsed.lastSender } : prev?.lastSender ? { lastSender: prev.lastSender } : {}),
				...(parsed.lastPreview ? { lastPreview: parsed.lastPreview } : prev?.lastPreview ? { lastPreview: prev.lastPreview } : {}),
				...(parsed.lastAt !== undefined ? { lastAt: parsed.lastAt } : prev?.lastAt !== undefined ? { lastAt: prev.lastAt } : {}),
				...(parsed.isRep !== undefined ? { isRep: parsed.isRep } : {}),
			};
			if (!prev || !chatroomStateEqual(prev, next)) {
				this.#chatrooms.set(parsed.room, next);
				changed = true;
			}
		}
		for (const existing of [...this.#chatrooms.keys()]) {
			if (!seen.has(existing)) {
				this.#chatrooms.delete(existing);
				changed = true;
			}
		}
		return changed;
	}

	ingestRelayRoom(room: unknown, selfSessionId = this.#sessionIdProvider()): boolean {
		const parsed = this.#parseRelayRoomObject(room, selfSessionId);
		if (!parsed) return false;
		const prev = this.#chatrooms.get(parsed.room);
		const next: InternalChatroomState = {
			room: parsed.room,
			unread: prev?.unread ?? 0,
			peerCount: parsed.peerCount,
			...(parsed.lastSender ? { lastSender: parsed.lastSender } : prev?.lastSender ? { lastSender: prev.lastSender } : {}),
			...(parsed.lastPreview ? { lastPreview: parsed.lastPreview } : prev?.lastPreview ? { lastPreview: prev.lastPreview } : {}),
			...(parsed.lastAt !== undefined ? { lastAt: parsed.lastAt } : prev?.lastAt !== undefined ? { lastAt: prev.lastAt } : {}),
			...(parsed.isRep !== undefined ? { isRep: parsed.isRep } : {}),
		};
		if (prev && chatroomStateEqual(prev, next)) return false;
		this.#chatrooms.set(parsed.room, next);
		return true;
	}

	ingestRelayHttpReply(path: string | undefined, value: unknown, selfSessionId = this.#sessionIdProvider()): boolean {
		if (!value || typeof value !== "object") return false;
		const rec = value as Record<string, unknown>;
		const cleanPath = typeof path === "string" ? path.split("?")[0] ?? "" : "";
		if (Array.isArray(rec.items) && (cleanPath === "" || cleanPath.endsWith("/rooms"))) {
			const hasRooms = rec.items.some((item) => item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string");
			if (hasRooms || cleanPath.endsWith("/rooms")) {
				return this.ingestRelayRooms(rec.items, selfSessionId);
			}
		}
		if (rec.room && typeof rec.room === "object") {
			const changed = this.ingestRelayRoom(rec.room, selfSessionId);
			const roomName = normalizeRoomName((rec.room as { name?: unknown }).name);
			// Reading a room detail clears local unread count for that room.
			if (roomName && Array.isArray(rec.messages)) {
				const existing = this.#chatrooms.get(roomName);
				if (existing && existing.unread > 0) {
					existing.unread = 0;
					return true;
				}
			}
			return changed;
		}
		return false;
	}

	ingestRelayFrame(
		frame: Record<string, unknown>,
		direction: "in" | "out",
		selfSessionId = this.#sessionIdProvider(),
	): boolean {
		if (!frame || typeof frame !== "object") return false;
		const type = frame.type;
		if (type === "room" && typeof frame.room === "string") {
			const room = normalizeRoomName(frame.room);
			if (!room) return false;
			const existing = this.#chatrooms.get(room) ?? { room, unread: 0, peerCount: 1 };
			const isRep = typeof frame.representative === "string" && selfSessionId ? frame.representative === selfSessionId : false;
			const next: InternalChatroomState = { ...existing, isRep };
			if (this.#chatrooms.has(room) && chatroomStateEqual(existing, next)) return false;
			this.#chatrooms.set(room, next);
			return true;
		}
		if (type === "message" || (direction === "out" && type === "send")) {
			const rawRoom =
				typeof frame.room === "string"
					? frame.room
					: typeof frame.to === "string" && frame.to.trim().startsWith("#")
						? frame.to
						: undefined;
			const room = normalizeRoomName(rawRoom);
			if (!room) return false;
			const existing = this.#chatrooms.get(room) ?? { room, unread: 0, peerCount: 1 };
			const lastPreview = cleanText(frame.text, MAX_CHATROOM_PREVIEW_CHARS);
			const lastAt = parseTimestampMs(frame.sentAt ?? frame.at) ?? this.#now();
			let lastSender: string | undefined;
			if (direction === "out") {
				lastSender = "you";
			} else {
				lastSender = extractSenderLabel(frame.from) || cleanText(frame.fromSessionId, MAX_CHATROOM_SENDER_CHARS) || undefined;
			}
			const next: InternalChatroomState = {
				...existing,
				unread: direction === "in" ? existing.unread + 1 : 0,
				...(lastSender ? { lastSender } : {}),
				...(lastPreview ? { lastPreview } : {}),
				lastAt,
			};
			this.#chatrooms.set(room, next);
			return true;
		}
		return false;
	}

	mergeWorkspaceRooms(rooms: readonly string[]): boolean {
		let changed = false;
		for (const raw of rooms) {
			const room = normalizeRoomName(raw);
			if (!room || this.#chatrooms.has(room)) continue;
			this.#chatrooms.set(room, { room, unread: 0, peerCount: 1 });
			changed = true;
		}
		return changed;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Snapshot builder

	snapshot(): AgentTelemetrySnapshot | undefined {
		const now = this.#now();
		const snap: AgentTelemetrySnapshot = {};
		let populated = false;

		if (this.#tokensPerSec !== undefined) {
			snap.tokensPerSec = roundTps(this.#tokensPerSec);
			populated = true;
		}
		if (this.#sparkline.length > 0) {
			snap.sparkline = this.#sparkline.slice(-MAX_SPARKLINE_SAMPLES);
			populated = true;
		}
		if (this.#ttftMs !== undefined) {
			snap.ttftMs = Math.max(0, Math.round(this.#ttftMs));
			populated = true;
		}

		const inflightThinking =
			this.#currentTurn && !this.#currentTurn.usageFinalized ? Math.round(this.#currentTurn.thinkingChars / 4) : 0;
		const inflightOutput =
			this.#currentTurn && !this.#currentTurn.usageFinalized ? Math.round(this.#currentTurn.outputChars / 4) : 0;

		if (this.#usage.hasUsage || inflightThinking > 0 || inflightOutput > 0) {
			const thinking = this.#usage.thinking + inflightThinking;
			const output = this.#usage.output + inflightOutput;
			const input = this.#usage.input;
			const cacheRead = this.#usage.cacheRead;
			const cacheWrite = this.#usage.cacheWrite;
			const totalTokens = Math.max(this.#usage.totalTokens + inflightThinking + inflightOutput, input + output + thinking + cacheRead + cacheWrite);
			const usage: AgentUsageTelemetry = {
				input,
				output,
				thinking,
				cacheRead,
				cacheWrite,
				totalTokens,
				...(this.#usage.hasCost ? { costUsd: roundUsd(this.#usage.costUsd) } : {}),
				...(this.#usage.cacheSavedUsd > 0 ? { cacheSavedUsd: roundUsd(this.#usage.cacheSavedUsd) } : {}),
			};
			snap.usage = usage;
			populated = true;
		}

		const contextBreakdown = this.#buildContextBreakdown(inflightThinking, inflightOutput);
		if (contextBreakdown) {
			snap.contextBreakdown = contextBreakdown;
			populated = true;
		}

		const turns = this.#buildTurnsSnapshot(now);
		if (turns.length > 0) {
			snap.turns = turns;
			populated = true;
		}

		if (this.#toolTotalCalls > 0) {
			const byTool: AgentToolStatEntry[] = [...this.#byTool.values()]
				.sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls || a.name.localeCompare(b.name))
				.slice(0, MAX_TOOL_STATS_BY_TOOL)
				.map((entry) => ({
					name: entry.name,
					calls: entry.calls,
					errors: entry.errors,
					totalMs: Math.max(0, Math.round(entry.totalMs)),
				}));
			const toolStats: AgentToolStats = {
				totalCalls: this.#toolTotalCalls,
				errorCount: this.#toolErrorCount,
				totalDurationMs: Math.max(0, Math.round(this.#toolTotalDurationMs)),
				byTool,
				hotspots: this.#hotspots.slice(0, MAX_TOOL_HOTSPOTS).map((h) => ({ ...h })),
			};
			snap.toolStats = toolStats;
			populated = true;
		}

		if (this.#chatrooms.size > 0) {
			snap.chatrooms = [...this.#chatrooms.values()]
				.sort((a, b) => b.unread - a.unread || (b.lastAt ?? 0) - (a.lastAt ?? 0) || a.room.localeCompare(b.room))
				.slice(0, MAX_CHATROOMS)
				.map((room) => ({
					room: room.room,
					unread: room.unread,
					peerCount: room.peerCount,
					...(room.lastSender ? { lastSender: room.lastSender } : {}),
					...(room.lastPreview ? { lastPreview: room.lastPreview } : {}),
					...(room.lastAt !== undefined ? { lastAt: room.lastAt } : {}),
					...(room.isRep !== undefined ? { isRep: room.isRep } : {}),
				}));
			populated = true;
		}

		return populated ? snap : undefined;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Internal lifecycle helpers

	#startTurn(now: number): ActiveTurnState {
		const turnIndex = ++this.#turnCounter;
		const turn: ActiveTurnState = {
			id: `turn-${turnIndex}`,
			turnIndex,
			startedAt: now,
			ttftMs: 0,
			thinkingMs: 0,
			outputMs: 0,
			toolMs: 0,
			activeToolCount: 0,
			toolIntervalMaxDurationMs: 0,
			toolCount: 0,
			toolNames: [],
			thinkingChars: 0,
			outputChars: 0,
			usageFinalized: false,
		};
		this.#currentTurn = turn;
		this.#streamSamples = [];
		this.#turnSmoothedTps = undefined;
		this.#prevSmoothedTps = undefined;
		this.#lastRateAt = undefined;
		this.#lastRateDtMs = 0;
		return turn;
	}

	#handleMessageUpdate(event: TelemetryEventInput, now: number): boolean {
		const ame = event.assistantMessageEvent;
		const kind = typeof ame?.type === "string" ? ame.type : typeof event.kind === "string" ? event.kind : undefined;
		if (!kind) return false;
		const delta = typeof ame?.delta === "string" ? ame.delta : typeof event.delta === "string" ? event.delta : "";
		const turn = this.#currentTurn ?? this.#startTurn(now);

		switch (kind) {
			case "start":
				return false;
			case "thinking_start": {
				this.#recordFirstToken(turn, now);
				this.#closeOutputPhase(turn, now);
				if (turn.thinkingStartedAt === undefined) turn.thinkingStartedAt = now;
				if (turn.streamAnchorAt === undefined) turn.streamAnchorAt = now;
				return true;
			}
			case "thinking_delta": {
				this.#recordFirstToken(turn, now);
				this.#closeOutputPhase(turn, now);
				if (turn.thinkingStartedAt === undefined) turn.thinkingStartedAt = now;
				if (turn.streamAnchorAt === undefined) turn.streamAnchorAt = now;
				if (delta.length > 0) {
					turn.thinkingChars += delta.length;
					this.#recordStreamDelta(turn, now, utf8Length(delta) / 4);
				}
				return true;
			}
			case "thinking_end": {
				this.#closeThinkingPhase(turn, now);
				return true;
			}
			case "text_start":
			case "toolcall_start": {
				this.#recordFirstToken(turn, now);
				this.#closeThinkingPhase(turn, now);
				if (turn.outputStartedAt === undefined) turn.outputStartedAt = now;
				if (turn.streamAnchorAt === undefined) turn.streamAnchorAt = now;
				return true;
			}
			case "text_delta":
			case "toolcall_delta": {
				this.#recordFirstToken(turn, now);
				this.#closeThinkingPhase(turn, now);
				if (turn.outputStartedAt === undefined) turn.outputStartedAt = now;
				if (turn.streamAnchorAt === undefined) turn.streamAnchorAt = now;
				if (delta.length > 0) {
					turn.outputChars += delta.length;
					this.#recordStreamDelta(turn, now, utf8Length(delta) / 4);
				}
				return true;
			}
			case "text_end":
			case "toolcall_end": {
				this.#closeOutputPhase(turn, now);
				return true;
			}
			case "done":
			case "error": {
				this.#closeGenerationPhases(turn, now);
				const finalMsg = (ame?.message ?? ame?.error) as AssistantMessageLike | undefined;
				if (finalMsg && !turn.usageFinalized) {
					this.#applyTurnMessageUsage(turn, finalMsg, now);
				}
				return true;
			}
			default:
				return false;
		}
	}

	#recordFirstToken(turn: ActiveTurnState, now: number): void {
		if (turn.firstTokenAt !== undefined) return;
		turn.firstTokenAt = now;
		turn.ttftMs = Math.max(0, Math.round(now - turn.startedAt));
		this.#ttftMs = turn.ttftMs;
	}

	#closeThinkingPhase(turn: ActiveTurnState, now: number): void {
		if (turn.thinkingStartedAt === undefined) return;
		turn.thinkingMs += Math.max(0, Math.round(now - turn.thinkingStartedAt));
		turn.thinkingStartedAt = undefined;
	}

	#closeOutputPhase(turn: ActiveTurnState, now: number): void {
		if (turn.outputStartedAt === undefined) return;
		turn.outputMs += Math.max(0, Math.round(now - turn.outputStartedAt));
		turn.outputStartedAt = undefined;
	}

	#closeGenerationPhases(turn: ActiveTurnState, now: number): void {
		this.#closeThinkingPhase(turn, now);
		this.#closeOutputPhase(turn, now);
	}

	#recordStreamDelta(turn: ActiveTurnState, now: number, deltaTokens: number): void {
		if (deltaTokens <= 0) return;
		if (turn.streamAnchorAt === undefined) {
			turn.streamAnchorAt = turn.firstTokenAt ?? now;
		}
		const cutoff = now - STREAM_RATE_WINDOW_MS;
		while (this.#streamSamples.length > 0 && this.#streamSamples[0]!.at < cutoff) {
			this.#streamSamples.shift();
		}
		// If a long pause (>= 2s) evicted every prior sample, start a fresh burst anchor at `now`
		// so the first resuming chunk neither collapses to 1 tok/s nor causes a 1ms-later 7000 tok/s spike.
		if (
			this.#streamSamples.length === 0 &&
			turn.streamAnchorAt !== undefined &&
			now - turn.streamAnchorAt >= STREAM_RATE_WINDOW_MS
		) {
			turn.streamAnchorAt = now;
		}
		this.#streamSamples.push({ at: now, tokens: deltaTokens });

		// Require a minimum elapsed burst window before reporting live throughput so coalesced
		// 1-2ms TCP SSE bursts never produce thousands of tok/s spikes.
		const burstElapsedMs = Math.max(0, now - turn.streamAnchorAt);
		if (burstElapsedMs < MIN_LIVE_RATE_WINDOW_MS) {
			return;
		}

		// Fixed trailing window denominator (`min(burstElapsedMs, 2000ms)`) ensures both chunked
		// bursts and post-pause resumptions reflect real trailing throughput without divide-by-1ms
		// explosions or single-chunk-over-entire-turn collapses.
		const effectiveMs = Math.min(burstElapsedMs, STREAM_RATE_WINDOW_MS);
		let tokensInWindow = 0;
		for (const sample of this.#streamSamples) {
			tokensInWindow += sample.tokens;
		}
		if (effectiveMs <= 0 || tokensInWindow <= 0) return;

		const rawTps = (tokensInWindow * 1000) / effectiveMs;
		let smoothedTps: number;
		if (this.#lastRateAt === undefined) {
			this.#prevSmoothedTps = undefined;
			this.#lastRateAt = now;
			this.#lastRateDtMs = 0;
			smoothedTps = rawTps;
		} else if (now <= this.#lastRateAt) {
			// Same-millisecond TCP burst: recompute from the prior timestamp's anchor so
			// chunk slicing never over-compounds EMA smoothing.
			if (this.#prevSmoothedTps === undefined || this.#lastRateDtMs <= 0) {
				smoothedTps = rawTps;
			} else {
				const alpha = Math.min(MAX_STREAM_RATE_EMA_ALPHA, 1 - Math.exp(-this.#lastRateDtMs / STREAM_RATE_EMA_TAU_MS));
				smoothedTps = this.#prevSmoothedTps * (1 - alpha) + rawTps * alpha;
			}
		} else {
			const dtMs = now - this.#lastRateAt;
			this.#prevSmoothedTps = this.#turnSmoothedTps;
			this.#lastRateAt = now;
			this.#lastRateDtMs = dtMs;
			const alpha = Math.min(MAX_STREAM_RATE_EMA_ALPHA, 1 - Math.exp(-dtMs / STREAM_RATE_EMA_TAU_MS));
			smoothedTps =
				this.#prevSmoothedTps === undefined ? rawTps : this.#prevSmoothedTps * (1 - alpha) + rawTps * alpha;
		}
		this.#turnSmoothedTps = smoothedTps;

		const tps = roundTps(smoothedTps);
		if (tps > 0) {
			this.#tokensPerSec = tps;
			turn.tokensPerSec = tps;
			if (now - this.#lastSparkAt >= this.#sparklineIntervalMs) {
				this.#pushSparkline(tps, now);
			}
		}
	}

	#pushSparkline(tps: number, now: number): void {
		const rounded = roundTps(tps);
		this.#sparkline.push(rounded);
		while (this.#sparkline.length > MAX_SPARKLINE_SAMPLES) {
			this.#sparkline.shift();
		}
		this.#lastSparkAt = now;
	}

	#extractAndAccumulateUsage(
		msg: AssistantMessageLike,
		streamedThinkingChars: number,
		modelCost: ModelCostLike | undefined,
	):
		| {
				input: number;
				cacheRead: number;
				cacheWrite: number;
				thinkingTokens: number;
				outputTokens: number;
				costUsd?: number;
				cacheSavedUsd: number;
		  }
		| undefined {
		const raw = msg.usage;
		if (!raw || typeof raw !== "object") return undefined;

		const input = nonNegInt(raw.input);
		const rawOutput = nonNegInt(raw.output);
		const cacheRead = nonNegInt(raw.cacheRead);
		const cacheWrite = nonNegInt(raw.cacheWrite);

		let thinkingTokens = 0;
		if (typeof raw.reasoning === "number" && Number.isFinite(raw.reasoning) && raw.reasoning >= 0) {
			thinkingTokens = Math.min(rawOutput, Math.round(raw.reasoning));
		} else {
			const blockThinkingChars = countThinkingCharsInContent(msg.content);
			const effectiveThinkingChars = blockThinkingChars > 0 ? blockThinkingChars : streamedThinkingChars;
			if (effectiveThinkingChars > 0 && rawOutput > 0) {
				thinkingTokens = Math.min(rawOutput, Math.round(effectiveThinkingChars / 4));
			}
		}
		const outputTokens = Math.max(0, rawOutput - thinkingTokens);
		const sumTokens = input + cacheRead + cacheWrite + thinkingTokens + outputTokens;
		const totalTokens = Math.max(nonNegInt(raw.totalTokens), sumTokens);

		if (totalTokens === 0 && !raw.cost) return undefined;

		const rates = resolveModelCostRates(modelCost, input + cacheRead + cacheWrite);
		const reportedTotal = nonNegFloat(raw.cost?.total);
		const reportedSum =
			nonNegFloat(raw.cost?.input) +
			nonNegFloat(raw.cost?.output) +
			nonNegFloat(raw.cost?.cacheRead) +
			nonNegFloat(raw.cost?.cacheWrite);

		let costUsd: number | undefined;
		if (reportedTotal > 0) {
			costUsd = reportedTotal;
		} else if (reportedSum > 0) {
			costUsd = reportedSum;
		} else if (rates) {
			const computed =
				(input * rates.input + rawOutput * rates.output + cacheRead * rates.cacheRead + cacheWrite * rates.cacheWrite) / 1_000_000;
			if (computed > 0) costUsd = computed;
		} else if (raw.cost && typeof raw.cost.total === "number" && Number.isFinite(raw.cost.total) && raw.cost.total >= 0) {
			costUsd = raw.cost.total;
		}

		let cacheSavedUsd = 0;
		if (cacheRead > 0) {
			const reportedInputCost = nonNegFloat(raw.cost?.input);
			const reportedCacheReadCost = nonNegFloat(raw.cost?.cacheRead);
			if (input > 0 && reportedInputCost > 0) {
				const effectiveInputRatePerTok = reportedInputCost / input;
				const actualCacheReadCost =
					reportedCacheReadCost > 0 ? reportedCacheReadCost : rates ? (cacheRead * rates.cacheRead) / 1_000_000 : 0;
				cacheSavedUsd = Math.max(0, cacheRead * effectiveInputRatePerTok - actualCacheReadCost);
			} else if (rates) {
				const uncachedCost = (cacheRead * rates.input) / 1_000_000;
				const actualCacheReadCost =
					reportedCacheReadCost > 0 ? reportedCacheReadCost : (cacheRead * rates.cacheRead) / 1_000_000;
				cacheSavedUsd = Math.max(0, uncachedCost - actualCacheReadCost);
			}
		}

		this.#usage.input += input;
		this.#usage.output += outputTokens;
		this.#usage.thinking += thinkingTokens;
		this.#usage.cacheRead += cacheRead;
		this.#usage.cacheWrite += cacheWrite;
		this.#usage.totalTokens += totalTokens;
		this.#usage.hasUsage = true;
		if (costUsd !== undefined) {
			this.#usage.costUsd += costUsd;
			this.#usage.hasCost = true;
		}
		if (cacheSavedUsd > 0) {
			this.#usage.cacheSavedUsd += cacheSavedUsd;
		}

		this.#latestRequestUsage = {
			input,
			cacheRead,
			cacheWrite,
			thinking: thinkingTokens,
			output: outputTokens,
			hasData: true,
		};

		return {
			input,
			cacheRead,
			cacheWrite,
			thinkingTokens,
			outputTokens,
			...(costUsd !== undefined ? { costUsd: roundUsd(costUsd) } : {}),
			cacheSavedUsd: roundUsd(cacheSavedUsd),
		};
	}

	#applyTurnMessageUsage(turn: ActiveTurnState, msg: AssistantMessageLike, now: number): void {
		turn.usageFinalized = true;
		const applied = this.#extractAndAccumulateUsage(msg, turn.thinkingChars, this.#modelCostProvider());
		if (!applied) return;

		turn.thinkingTokens = applied.thinkingTokens;
		turn.outputTokens = applied.outputTokens;
		if (applied.costUsd !== undefined) turn.costUsd = applied.costUsd;

		// Refine tokens/sec using authoritative generated token count and measured generation duration.
		const totalGenTokens = applied.thinkingTokens + applied.outputTokens;
		let genMs = turn.thinkingMs + turn.outputMs;
		if (genMs <= 0 && typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) && msg.durationMs > 0) {
			genMs = Math.max(1, Math.round(msg.durationMs - turn.ttftMs));
			if (applied.thinkingTokens > 0 && applied.outputTokens > 0) {
				const thinkShare = applied.thinkingTokens / Math.max(1, totalGenTokens);
				turn.thinkingMs = Math.round(genMs * thinkShare);
				turn.outputMs = Math.max(0, genMs - turn.thinkingMs);
			} else if (applied.thinkingTokens > 0) {
				turn.thinkingMs = genMs;
			} else {
				turn.outputMs = genMs;
			}
		}
		if (totalGenTokens > 0 && genMs > 0) {
			let effectiveGenMs = genMs;
			// Guard against buffered/non-streaming gateway responses where the entire body arrives in
			// <100ms after a long TTFT (preventing 10,000+ tok/s finalization artifacts).
			if (effectiveGenMs < MIN_FINAL_GEN_MS && (totalGenTokens * 1000) / effectiveGenMs > BUFFERED_FLUSH_TPS_THRESHOLD) {
				const wallMs =
					typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) && msg.durationMs > effectiveGenMs
						? Math.round(msg.durationMs)
						: Math.max(effectiveGenMs, Math.round(now - turn.startedAt));
				if (wallMs > effectiveGenMs) {
					effectiveGenMs = wallMs;
				}
			}
			const finalTps = roundTps((totalGenTokens * 1000) / effectiveGenMs);
			if (finalTps > 0) {
				turn.tokensPerSec = finalTps;
				this.#tokensPerSec = finalTps;
				this.#pushSparkline(finalTps, now);
			}
		}
	}

	#finalizeCurrentTurn(now: number): void {
		const turn = this.#currentTurn;
		if (!turn) return;
		this.#closeGenerationPhases(turn, now);
		if (turn.activeToolCount > 0 && turn.toolIntervalStartedAt !== undefined) {
			const wallDelta = Math.max(0, Math.round(now - turn.toolIntervalStartedAt));
			turn.toolMs += Math.max(wallDelta, turn.toolIntervalMaxDurationMs);
			turn.activeToolCount = 0;
			turn.toolIntervalStartedAt = undefined;
			turn.toolIntervalMaxDurationMs = 0;
		}
		const finalized = this.#materializeTurn(turn, now, false);
		if (finalized.tokensPerSec !== undefined && finalized.tokensPerSec > 0 && this.#sparkline.at(-1) !== finalized.tokensPerSec) {
			this.#pushSparkline(finalized.tokensPerSec, now);
		}
		this.#completedTurns.push(finalized);
		while (this.#completedTurns.length > MAX_TELEMETRY_TURNS) {
			this.#completedTurns.shift();
		}
		this.#currentTurn = undefined;
		this.#streamSamples = [];
	}

	#materializeTurn(turn: ActiveTurnState, now: number, isLive: boolean): AgentTurnTelemetry {
		const liveThinkingMs =
			turn.thinkingMs + (isLive && turn.thinkingStartedAt !== undefined ? Math.max(0, Math.round(now - turn.thinkingStartedAt)) : 0);
		const liveOutputMs =
			turn.outputMs + (isLive && turn.outputStartedAt !== undefined ? Math.max(0, Math.round(now - turn.outputStartedAt)) : 0);
		const liveToolMs =
			turn.toolMs +
			(isLive && turn.activeToolCount > 0 && turn.toolIntervalStartedAt !== undefined
				? Math.max(Math.max(0, Math.round(now - turn.toolIntervalStartedAt)), turn.toolIntervalMaxDurationMs)
				: 0);
		const ttftMs =
			turn.firstTokenAt !== undefined
				? turn.ttftMs
				: isLive && turn.toolCount === 0
					? Math.max(0, Math.round(now - turn.startedAt))
					: turn.ttftMs;

		const thinkingTokens =
			turn.thinkingTokens !== undefined
				? turn.thinkingTokens
				: turn.thinkingChars > 0
					? Math.round(turn.thinkingChars / 4)
					: undefined;
		const outputTokens =
			turn.outputTokens !== undefined
				? turn.outputTokens
				: turn.outputChars > 0
					? Math.round(turn.outputChars / 4)
					: undefined;

		let tokensPerSec = turn.tokensPerSec;
		const totalGenTok = (thinkingTokens ?? 0) + (outputTokens ?? 0);
		const totalGenMs = liveThinkingMs + liveOutputMs;
		if (tokensPerSec === undefined && totalGenTok > 0 && totalGenMs > 0) {
			tokensPerSec = roundTps((totalGenTok * 1000) / totalGenMs);
		}

		const detailParts: string[] = [`Turn #${turn.turnIndex}`];
		if (ttftMs > 0) detailParts.push(`TTFT ${fmtSeconds(ttftMs)}`);
		if (liveThinkingMs > 0 || (thinkingTokens ?? 0) > 0) {
			detailParts.push(
				`Thinking ${fmtSeconds(liveThinkingMs)}${thinkingTokens ? ` (${fmtTokensShort(thinkingTokens)})` : ""}`,
			);
		}
		if (liveOutputMs > 0 || (outputTokens ?? 0) > 0) {
			detailParts.push(
				`Output ${fmtSeconds(liveOutputMs)}${tokensPerSec ? ` (${tokensPerSec} tok/s)` : ""}`,
			);
		}
		if (turn.toolCount > 0 || liveToolMs > 0) {
			const uniqueNames = [...new Set(turn.toolNames)].slice(0, 2).join(" + ");
			detailParts.push(`Tools ${fmtSeconds(liveToolMs)}${uniqueNames ? ` (${uniqueNames})` : ""}`);
		}
		if (turn.costUsd !== undefined && turn.costUsd > 0) {
			detailParts.push(fmtCostShort(turn.costUsd));
		}

		return {
			id: turn.id,
			turnIndex: turn.turnIndex,
			ttftMs: Math.max(0, Math.round(ttftMs)),
			thinkingMs: Math.max(0, Math.round(liveThinkingMs)),
			outputMs: Math.max(0, Math.round(liveOutputMs)),
			toolMs: Math.max(0, Math.round(liveToolMs)),
			...(tokensPerSec !== undefined ? { tokensPerSec: roundTps(tokensPerSec) } : {}),
			...(thinkingTokens !== undefined ? { thinkingTokens: Math.max(0, Math.round(thinkingTokens)) } : {}),
			...(outputTokens !== undefined ? { outputTokens: Math.max(0, Math.round(outputTokens)) } : {}),
			toolCount: turn.toolCount,
			...(turn.costUsd !== undefined ? { costUsd: roundUsd(turn.costUsd) } : {}),
			detail: cleanText(detailParts.join("  "), MAX_TURN_DETAIL_CHARS),
		};
	}

	#buildTurnsSnapshot(now: number): AgentTurnTelemetry[] {
		const out = [...this.#completedTurns];
		if (this.#currentTurn) {
			out.push(this.#materializeTurn(this.#currentTurn, now, true));
		}
		return out.slice(-MAX_TELEMETRY_TURNS);
	}

	#buildContextBreakdown(inflightThinking: number, inflightOutput: number): AgentContextBreakdown | undefined {
		const ctx = this.#contextProvider();
		const window = nonNegInt(ctx.contextUsage?.contextWindow ?? ctx.contextWindow);
		if (window <= 0) return undefined;

		const hasAnyTokens =
			(ctx.contextUsage?.tokens ?? 0) > 0 ||
			this.#latestRequestUsage.hasData ||
			inflightThinking > 0 ||
			inflightOutput > 0;
		if (!hasAnyTokens) return undefined;

		const isStreamingInflight = Boolean(
			this.#currentTurn && !this.#currentTurn.usageFinalized && (inflightThinking > 0 || inflightOutput > 0),
		);
		const latestPromptTokens =
			this.#latestRequestUsage.input + this.#latestRequestUsage.cacheRead + this.#latestRequestUsage.cacheWrite;
		const latestTotalTokens = latestPromptTokens + this.#latestRequestUsage.thinking + this.#latestRequestUsage.output;

		let thinking: number;
		let output: number;
		let promptBudget: number;
		if (isStreamingInflight) {
			// Anchor promptBudget to the settled pre-turn context so Turn 2+ streaming never shrinks
			// cacheRead/input or double-counts prior-turn thinking/output.
			promptBudget = ctx.contextUsage
				? nonNegInt(ctx.contextUsage.tokens)
				: this.#latestRequestUsage.hasData
					? latestTotalTokens
					: 0;
			thinking = inflightThinking;
			output = inflightOutput;
		} else {
			thinking = this.#latestRequestUsage.thinking;
			output = this.#latestRequestUsage.output;
			const totalCtx = ctx.contextUsage ? nonNegInt(ctx.contextUsage.tokens) : latestTotalTokens;
			promptBudget = Math.max(0, totalCtx - thinking - output);
		}

		const rawCacheRead = Math.min(promptBudget, this.#latestRequestUsage.cacheRead);
		const rawUncachedInput = Math.max(0, promptBudget - rawCacheRead);
		const rawSystem = nonNegInt(ctx.systemTokens);

		let system = 0;
		let cacheRead = rawCacheRead;
		let input = rawUncachedInput;
		if (rawSystem > 0 && promptBudget > 0) {
			system = Math.min(rawSystem, promptBudget);
			const fromCache = Math.min(system, cacheRead);
			cacheRead -= fromCache;
			const remainder = system - fromCache;
			input = Math.max(0, input - remainder);
		}

		// When live session semantic composition is available, normalize it proportionally against
		// the authoritative total context size so all 7 Magpie-style categories sum cleanly to used tokens
		// while preserving exact legacy 6-field compatibility for older N-1 clients.
		if (ctx.composition) {
			let semantic: SessionContextComposition;
			if (isStreamingInflight) {
				if (promptBudget > 0) {
					const base = normalizeSemanticComposition(ctx.composition, promptBudget);
					semantic = {
						...base,
						thinking: base.thinking + inflightThinking,
						assistantText: base.assistantText + inflightOutput,
					};
				} else {
					semantic = {
						systemPrompt: nonNegInt(ctx.composition.systemPrompt),
						toolDefinitions: nonNegInt(ctx.composition.toolDefinitions),
						userMessages: nonNegInt(ctx.composition.userMessages),
						assistantText: nonNegInt(ctx.composition.assistantText) + inflightOutput,
						toolCalls: nonNegInt(ctx.composition.toolCalls),
						toolResults: nonNegInt(ctx.composition.toolResults),
						thinking: nonNegInt(ctx.composition.thinking) + inflightThinking,
					};
				}
			} else {
				const totalUsed = promptBudget + thinking + output;
				semantic = normalizeSemanticComposition(ctx.composition, totalUsed);
			}

			const semanticTotal =
				semantic.systemPrompt +
				semantic.toolDefinitions +
				semantic.userMessages +
				semantic.assistantText +
				semantic.toolCalls +
				semantic.toolResults +
				semantic.thinking;

			// Keep legacy fields consistent with `semanticTotal` so older clients also see exact totals.
			const legacyThinking = semantic.thinking;
			const legacyOutput = isStreamingInflight ? inflightOutput : Math.min(output, Math.max(0, semanticTotal - legacyThinking));
			const legacyPromptBudget = Math.max(0, semanticTotal - legacyThinking - legacyOutput);
			const legacySystem = Math.min(semantic.systemPrompt + semantic.toolDefinitions, legacyPromptBudget);
			const legacyCacheRead = Math.min(Math.max(0, legacyPromptBudget - legacySystem), cacheRead);
			const legacyInput = Math.max(0, legacyPromptBudget - legacySystem - legacyCacheRead);

			return {
				system: legacySystem,
				cacheRead: legacyCacheRead,
				input: legacyInput,
				thinking: legacyThinking,
				output: legacyOutput,
				window,
				systemPrompt: semantic.systemPrompt,
				toolDefinitions: semantic.toolDefinitions,
				userMessages: semantic.userMessages,
				assistantText: semantic.assistantText,
				toolCalls: semantic.toolCalls,
				toolResults: semantic.toolResults,
			};
		}

		return {
			system,
			cacheRead,
			input,
			thinking,
			output,
			window,
		};
	}

	#recordToolCompletion(callId: string, name: string, summary: string, durationMs: number, isError: boolean): void {
		this.#toolTotalCalls += 1;
		if (isError) this.#toolErrorCount += 1;
		this.#toolTotalDurationMs += durationMs;

		const existing = this.#byTool.get(name);
		if (existing) {
			existing.calls += 1;
			if (isError) existing.errors += 1;
			existing.totalMs += durationMs;
		} else {
			this.#byTool.set(name, { name, calls: 1, errors: isError ? 1 : 0, totalMs: durationMs });
		}

		const hotspot: AgentToolHotspot = {
			callId: cleanText(callId, 256) || `tc-${this.#toolTotalCalls}`,
			name,
			summary: cleanText(summary, MAX_TOOL_SUMMARY_CHARS),
			durationMs,
			...(isError ? { isError: true } : {}),
		};
		this.#hotspots.push(hotspot);
		this.#hotspots.sort((a, b) => b.durationMs - a.durationMs || a.callId.localeCompare(b.callId));
		if (this.#hotspots.length > MAX_TOOL_HOTSPOTS) {
			this.#hotspots.length = MAX_TOOL_HOTSPOTS;
		}
	}

	#parseRelayRoomObject(raw: unknown, selfSessionId: string | undefined): InternalChatroomState | undefined {
		if (!raw || typeof raw !== "object") return undefined;
		const rec = raw as {
			name?: unknown;
			members?: unknown;
			representative?: unknown;
			lastMessage?: { from?: unknown; text?: unknown; at?: unknown; sentAt?: unknown };
			updatedAt?: unknown;
		};
		const room = normalizeRoomName(rec.name);
		if (!room) return undefined;
		const members = Array.isArray(rec.members) ? rec.members : [];
		if (selfSessionId && members.length > 0) {
			const isMember = members.some(
				(m) => m && typeof m === "object" && (m as { sessionId?: unknown }).sessionId === selfSessionId,
			);
			if (!isMember) return undefined;
		}
		const peerCount = members.length;
		const isRep = typeof rec.representative === "string" && selfSessionId ? rec.representative === selfSessionId : undefined;
		const lastSender = extractSenderLabel(rec.lastMessage?.from);
		const lastPreview = cleanText(rec.lastMessage?.text, MAX_CHATROOM_PREVIEW_CHARS);
		const lastAt = parseTimestampMs(rec.lastMessage?.at ?? rec.lastMessage?.sentAt ?? rec.updatedAt);
		return {
			room,
			unread: 0,
			peerCount,
			...(lastSender ? { lastSender } : {}),
			...(lastPreview ? { lastPreview } : {}),
			...(lastAt !== undefined ? { lastAt } : {}),
			...(isRep !== undefined ? { isRep } : {}),
		};
	}
}

function normalizeRoomName(raw: unknown): string | undefined {
	return normalizeChatroomName(raw);
}

function extractSenderLabel(raw: unknown): string | undefined {
	if (typeof raw === "string") return cleanText(raw, MAX_CHATROOM_SENDER_CHARS) || undefined;
	if (!raw || typeof raw !== "object") return undefined;
	const rec = raw as { kind?: unknown; name?: unknown; title?: unknown; sessionId?: unknown; deviceName?: unknown };
	if (rec.kind === "web") return "web";
	const label =
		cleanText(rec.name, MAX_CHATROOM_SENDER_CHARS) ||
		cleanText(rec.title, MAX_CHATROOM_SENDER_CHARS) ||
		cleanText(rec.sessionId, MAX_CHATROOM_SENDER_CHARS);
	return label || undefined;
}

function parseTimestampMs(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.round(raw);
	if (typeof raw === "string" && raw.trim().length > 0) {
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
	}
	return undefined;
}

function chatroomStateEqual(a: InternalChatroomState, b: InternalChatroomState): boolean {
	return (
		a.room === b.room &&
		a.unread === b.unread &&
		a.peerCount === b.peerCount &&
		a.lastSender === b.lastSender &&
		a.lastPreview === b.lastPreview &&
		a.lastAt === b.lastAt &&
		a.isRep === b.isRep
	);
}

// ---------------------------------------------------------------------------------------------------------------
// Throttled telemetry broadcaster

/**
 * Leading + trailing edge throttler for live telemetry updates so high-frequency streaming deltas
 * never flood IPC or WebSocket channels while lifecycle boundaries flush immediately.
 */
export class TelemetryBroadcaster {
	#emit: (snapshot: AgentTelemetrySnapshot) => void;
	#throttleMs: number;
	#now: () => number;
	#lastEmitAt = -Infinity;
	#timer: NodeJS.Timeout | undefined;
	#pendingGetter: (() => AgentTelemetrySnapshot | undefined) | undefined;

	constructor(
		emit: (snapshot: AgentTelemetrySnapshot) => void,
		throttleMs = DEFAULT_TELEMETRY_THROTTLE_MS,
		now: () => number = () => Date.now(),
	) {
		this.#emit = emit;
		this.#throttleMs = Math.max(0, throttleMs);
		this.#now = now;
	}

	schedule(getSnapshot: () => AgentTelemetrySnapshot | undefined, immediate = false): void {
		if (immediate || this.#throttleMs === 0) {
			this.#clearTimer();
			const snap = getSnapshot();
			if (snap) {
				this.#lastEmitAt = this.#now();
				this.#emit(snap);
			}
			return;
		}
		const elapsed = this.#now() - this.#lastEmitAt;
		if (elapsed >= this.#throttleMs && !this.#timer) {
			const snap = getSnapshot();
			if (snap) {
				this.#lastEmitAt = this.#now();
				this.#emit(snap);
			}
			return;
		}
		this.#pendingGetter = getSnapshot;
		if (this.#timer) return;
		const delay = Math.max(1, this.#throttleMs - Math.max(0, elapsed));
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			const getter = this.#pendingGetter;
			this.#pendingGetter = undefined;
			const snap = getter?.();
			if (snap) {
				this.#lastEmitAt = this.#now();
				this.#emit(snap);
			}
		}, delay);
		this.#timer.unref();
	}

	flush(getSnapshot?: () => AgentTelemetrySnapshot | undefined): void {
		const getter = getSnapshot ?? this.#pendingGetter;
		this.#clearTimer();
		const snap = getter?.();
		if (snap) {
			this.#lastEmitAt = this.#now();
			this.#emit(snap);
		}
	}

	cancel(): void {
		this.#clearTimer();
	}

	#clearTimer(): void {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
		this.#pendingGetter = undefined;
	}
}

export interface ReconstructTelemetryOptions {
	provider?: string;
	model?: string;
	contextWindow?: number;
	modelCost?: ModelCostLike;
}

export interface ReconstructedSessionTelemetry {
	telemetry?: AgentTelemetrySnapshot;
	contextUsage?: AgentContextUsage;
	provider?: string;
	model?: string;
	contextWindow?: number;
}

/**
 * Reconstructs historical HUD telemetry (`usage`, `contextBreakdown`, `turns`, `toolStats`, `tokensPerSec`,
 * `ttftMs`) and `contextUsage` directly from persisted JSONL branch entries without waking a worker.
 */
export function reconstructTelemetryFromBranchEntries(
	entries: readonly unknown[],
	options: ReconstructTelemetryOptions = {},
): ReconstructedSessionTelemetry {
	let provider = options.provider;
	let model = options.model;
	let latestCompactionIdx = -1;
	let latestContextTokens: number | undefined;

	for (let i = 0; i < entries.length; i++) {
		const raw = entries[i];
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as {
			type?: unknown;
			provider?: unknown;
			modelId?: unknown;
			message?: AssistantMessageLike & { provider?: unknown; model?: unknown; stopReason?: unknown };
		};
		if (entry.type === "model_change") {
			if (typeof entry.provider === "string" && entry.provider) provider = entry.provider;
			if (typeof entry.modelId === "string" && entry.modelId) model = entry.modelId;
		} else if (entry.type === "compaction") {
			latestCompactionIdx = i;
			latestContextTokens = undefined;
		} else if (entry.type === "message" && entry.message && entry.message.role === "assistant") {
			const msg = entry.message;
			if (typeof msg.provider === "string" && msg.provider) provider = msg.provider;
			if (typeof msg.model === "string" && msg.model) model = msg.model;
			if (i > latestCompactionIdx && msg.stopReason !== "aborted" && msg.stopReason !== "error" && msg.usage) {
				const u = msg.usage;
				const sum = nonNegInt(u.input) + nonNegInt(u.cacheRead) + nonNegInt(u.cacheWrite) + nonNegInt(u.output);
				const total = Math.max(nonNegInt(u.totalTokens), sum);
				if (total > 0) latestContextTokens = total;
			}
		}
	}

	const contextWindow =
		typeof options.contextWindow === "number" && Number.isFinite(options.contextWindow) && options.contextWindow > 0
			? Math.round(options.contextWindow)
			: inferContextWindowFromModelId(model);

	const contextUsage: AgentContextUsage | undefined =
		latestContextTokens !== undefined && contextWindow !== undefined && contextWindow > 0
			? {
					tokens: latestContextTokens,
					contextWindow,
					percent: Math.min(100, Math.max(0, Math.round((latestContextTokens / contextWindow) * 100))),
				}
			: undefined;

	const { composition, systemTokens } = estimateBranchContextComposition(entries);
	const tracker = new AgentTelemetryTracker({
		modelCostProvider: () => options.modelCost,
		contextProvider: () => ({
			...(contextUsage ? { contextUsage } : {}),
			...(contextWindow !== undefined ? { contextWindow } : {}),
			...(systemTokens > 0 ? { systemTokens } : {}),
			...(composition ? { composition } : {}),
		}),
	});
	tracker.seedFromEntries(entries, options.modelCost);
	const telemetry = tracker.snapshot();

	return {
		...(telemetry ? { telemetry } : {}),
		...(contextUsage ? { contextUsage } : {}),
		...(provider ? { provider } : {}),
		...(model ? { model } : {}),
		...(contextWindow !== undefined ? { contextWindow } : {}),
	};
}
