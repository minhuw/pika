import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	type ContextView,
	type Conversation,
	defineDoc,
	defineDocFamily,
	InboxDoc,
	type InboxItem,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	type SubmissionId,
	type UserInput,
} from "@earendil-works/pi-durable";
import { canonicalJsonString } from "./approvals.ts";
import { sha256Hex, utf8ByteLength } from "./auth.ts";
import { sanitizeWellFormed, validateRequestId } from "./limits.ts";
import {
	type AdmissionKind,
	BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
	BOT_PROMPT_BUDGET_TOKENS,
	BYTE_COMPACTION_TRIGGER_BYTES,
	type CloudModelDescriptor,
	DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
	IMAGE_TOKEN_COST_ESTIMATE,
	type InternalAdmitRequestBody,
	type InternalReceiptOutcome,
	KiB,
	MANUAL_COMPACT_HIGH_KEEP_BYTES,
	MANUAL_COMPACT_HIGH_WATER_BYTES,
	MAX_ADMISSION_FIFO,
	MAX_ADMISSION_HOPS,
	MAX_COMPACTION_SUMMARY_BYTES,
	MAX_IMAGE_BASE64_BYTES,
	MAX_IMAGE_RAW_BYTES,
	MAX_IMAGES_PER_MESSAGE,
	MAX_INBOX_ITEMS,
	MAX_QUEUED_ITEM_BYTES,
	MAX_TOTAL_INBOX_BYTES,
	MAX_USER_INBOX_BYTES,
	MAX_USER_WIRE_BYTES,
	PIKA_CONTROL_PLANE_UNAVAILABLE,
	type PikaAdmissionState,
	type PostMessageBody,
	type PostMessageImageInput,
	PROACTIVE_COMPACT_KEEP_RECENT_BYTES,
	type TriggerKind,
	type TrustClass,
	USER_ENVELOPE_HEADROOM_BYTES,
} from "./types.ts";

export { IMAGE_TOKEN_COST_ESTIMATE };
export { BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS };

export const HOST_INTERNAL_RECEIPTS_SCHEMA = `CREATE TABLE IF NOT EXISTS host_internal_receipts (
	producer TEXT NOT NULL,
	occurrence_id TEXT NOT NULL,
	recipient TEXT NOT NULL,
	content_digest TEXT NOT NULL,
	submission_id TEXT,
	outcome TEXT NOT NULL CHECK(outcome IN ('admitted', 'discarded_stale_epoch')),
	admitted_at INTEGER NOT NULL,
	PRIMARY KEY (producer, occurrence_id, recipient)
) STRICT`;

export interface PikaInternalReceiptDocState {
	[key: string]: JsonValue;
	recorded: boolean;
	contentDigest: string;
	submissionId: string | null;
	outcome: InternalReceiptOutcome;
	admittedAt: number;
}

export const PikaInternalReceiptDoc = defineDocFamily<PikaInternalReceiptDocState, string>({
	kind: "pika.internal_receipt",
	version: 1,
	family: true,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({
		recorded: false,
		contentDigest: "",
		submissionId: null,
		outcome: "admitted",
		admittedAt: 0,
	}),
	checkpointWhen: () => true,
});

export async function makeInternalReceiptDocKey(
	producer: string,
	occurrenceId: string,
	recipient: string,
): Promise<string> {
	return sha256Hex(canonicalJsonString([producer, occurrenceId, recipient]));
}

export const PikaAdmissionDoc = defineDoc<PikaAdmissionState>({
	kind: "pika.admission",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({
		sealed: false,
		entries: [],
		pausedTaskId: null,
		userAbortedTaskId: null,
		userTakeoverEpoch: 0,
		convMinEpoch: 1,
		submissionEpochs: {},
		submissionContexts: {},
	}),
	checkpointWhen: () => true,
});

export class AdmissionError extends Error {
	readonly status: number;
	readonly code: string;
	readonly extra?: Record<string, unknown>;

	constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
		super(message);
		this.name = "AdmissionError";
		this.status = status;
		this.code = code;
		this.extra = extra;
	}
}

const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function estimateBase64DecodedBytes(b64: string): number {
	let padding = 0;
	if (b64.endsWith("==")) padding = 2;
	else if (b64.endsWith("=")) padding = 1;
	return Math.floor((b64.length * 3) / 4) - padding;
}

export function validateUserImage(img: PostMessageImageInput): ImageContent {
	if (!img || typeof img !== "object") {
		throw new AdmissionError(400, "invalid_image", "Image entry must be an object");
	}
	if (typeof img.mimeType !== "string" || !ALLOWED_IMAGE_MIME_TYPES.has(img.mimeType)) {
		throw new AdmissionError(
			400,
			"unsupported_image_type",
			`Unsupported image MIME type: ${String(img.mimeType)} (allowed: image/png, image/jpeg, image/webp)`,
		);
	}
	if (typeof img.data !== "string" || img.data.length === 0) {
		throw new AdmissionError(400, "invalid_image", "Image base64 data must be non-empty");
	}
	const base64Bytes = utf8ByteLength(img.data);
	if (base64Bytes > MAX_IMAGE_BASE64_BYTES) {
		throw new AdmissionError(
			413,
			"image_too_large",
			`Image base64 payload (${base64Bytes} B) exceeds ${MAX_IMAGE_BASE64_BYTES} B limit`,
		);
	}
	if (img.data.length % 4 !== 0 || !STRICT_BASE64_RE.test(img.data)) {
		throw new AdmissionError(400, "invalid_image", "Image data must be valid base64");
	}
	const rawBytes = estimateBase64DecodedBytes(img.data);
	if (rawBytes <= 0 || rawBytes > MAX_IMAGE_RAW_BYTES) {
		throw new AdmissionError(
			413,
			"image_too_large",
			`Decoded image size (${rawBytes} B) exceeds ${MAX_IMAGE_RAW_BYTES} B limit`,
		);
	}
	return {
		type: "image",
		mimeType: img.mimeType,
		data: img.data,
	};
}

export interface NormalizedPostMessage {
	requestId: string;
	content: UserInput;
	whenBusy: "steer" | "followUp";
	bodyHash: string;
	canonicalWireBytes: number;
	rawContentBytes: number;
	nonImageTextBytes: number;
	imageCount: number;
	estimatedTokens: number;
	serializedMessageBytes: number;
}

/**
 * Computes exact projected canonical Pika v3 user line byte length PLUS `512 B` reserved
 * envelope headroom (worst-case `e_999999999999`, `parentId`, ISO-8601 timestamp, + LF).
 */
export function computeCanonicalUserWireBytes(content: UserInput): number {
	const worstCaseEnvelope = {
		type: "message",
		id: "e_999999999999",
		parentId: "e_999999999999",
		timestamp: "2099-12-31T23:59:59.999Z",
		message: {
			role: "user",
			content,
			timestamp: 4102444799999,
		},
	};
	return utf8ByteLength(JSON.stringify(worstCaseEnvelope)) + 1 + USER_ENVELOPE_HEADROOM_BYTES;
}

/**
 * Measures the serialized byte contribution of a single `UserMessage` inside `context.messages`
 * (including image base64 bytes + JSON array comma) for the `4 MiB` active context byte ceiling.
 */
export function estimateSerializedUserMessageBytes(content: UserInput): number {
	return utf8ByteLength(JSON.stringify({ role: "user", content, timestamp: 4102444799999 })) + 1;
}

/**
 * Separates non-image UTF-8 text bytes from image block count so base64 image bytes are NEVER
 * divided by 3 as text tokens (Opus P1-2).
 */
export function measureContentForTokenEstimate(content: unknown): {
	nonImageTextBytes: number;
	imageCount: number;
} {
	if (typeof content === "string") {
		return { nonImageTextBytes: utf8ByteLength(content), imageCount: 0 };
	}
	if (Array.isArray(content)) {
		let nonImageTextBytes = 0;
		let imageCount = 0;
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const typed = block as {
				type?: unknown;
				text?: unknown;
				thinking?: unknown;
				name?: unknown;
				arguments?: unknown;
			};
			if (typed.type === "image") {
				imageCount++;
			} else if (typed.type === "text" && typeof typed.text === "string") {
				nonImageTextBytes += utf8ByteLength(typed.text);
			} else if (typed.type === "thinking" && typeof typed.thinking === "string") {
				nonImageTextBytes += utf8ByteLength(typed.thinking);
			} else if (typed.type === "toolCall") {
				nonImageTextBytes +=
					utf8ByteLength(typeof typed.name === "string" ? typed.name : "") +
					utf8ByteLength(JSON.stringify(typed.arguments ?? {}));
			} else {
				nonImageTextBytes += utf8ByteLength(JSON.stringify(block));
			}
		}
		return { nonImageTextBytes, imageCount };
	}
	if (content !== undefined && content !== null) {
		return { nonImageTextBytes: utf8ByteLength(JSON.stringify(content)), imageCount: 0 };
	}
	return { nonImageTextBytes: 0, imageCount: 0 };
}

/**
 * Conservative prompt token estimate: `Math.ceil(nonImageTextUtf8Bytes / 3) + imageCount * 1600`
 * (matching `apps/web` and `pi-ai` ~1,372–1,600 tokens/image; Opus P1-2).
 */
export function estimatePromptTokens(nonImageUtf8Bytes: number, imageCount = 0): number {
	const safeBytes = Number.isFinite(nonImageUtf8Bytes) ? Math.max(0, nonImageUtf8Bytes) : 0;
	const safeImages = Number.isFinite(imageCount) ? Math.max(0, Math.trunc(imageCount)) : 0;
	return Math.ceil(safeBytes / 3) + safeImages * IMAGE_TOKEN_COST_ESTIMATE;
}

export function estimateUserInputTokens(content: UserInput): number {
	const { nonImageTextBytes, imageCount } = measureContentForTokenEstimate(content);
	return estimatePromptTokens(nonImageTextBytes, imageCount);
}

export function estimateInboxItemsTokens(items: readonly InboxItem[]): number {
	let nonImageTextBytes = 0;
	let imageCount = 0;
	for (const item of items) {
		if (item.mode === "write") continue;
		const m = measureContentForTokenEstimate(item.content);
		nonImageTextBytes += m.nonImageTextBytes;
		imageCount += m.imageCount;
	}
	return estimatePromptTokens(nonImageTextBytes, imageCount);
}

export function estimatePendingInboxContextBytes(items: readonly InboxItem[]): number {
	let total = 0;
	for (const item of items) {
		if (item.mode === "write") {
			if (Array.isArray(item.entry.model) && item.entry.model.length > 0) {
				total += utf8ByteLength(JSON.stringify(item.entry.model));
			}
		} else {
			total += estimateSerializedUserMessageBytes(item.content);
		}
	}
	return total;
}

export const CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS = 4_096;

/**
 * Computes available input tokens for a model after reserving output `maxTokens` and an explicit
 * system-prompt reserve (Human default `4096`; Bot persona + selected tool schema cost).
 */
export function availableInputContextWindowWithReserve(
	contextWindow: number,
	maxTokens: number,
	systemReserveTokens: number,
): number {
	const ctxWin = Number.isFinite(contextWindow) ? Math.max(0, Math.trunc(contextWindow)) : 0;
	const maxOut = Number.isFinite(maxTokens) ? Math.max(0, Math.trunc(maxTokens)) : 0;
	const reserve = Number.isFinite(systemReserveTokens)
		? Math.max(0, Math.trunc(systemReserveTokens))
		: CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS;
	return Math.max(0, ctxWin - maxOut - reserve);
}

/**
 * Computes available input tokens for a model after reserving output `maxTokens` and
 * fixed `4096`-token system prompt headroom — matching Rust
 * `available_input_context_window(context_window, max_tokens)` exactly (RFC-010 P1-02).
 */
export function availableInputContextWindow(contextWindow: number, maxTokens: number): number {
	return availableInputContextWindowWithReserve(
		contextWindow,
		maxTokens,
		CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS,
	);
}

/**
 * Computes available input tokens for a model descriptor (Human fixed `4096` reserve).
 */
export function availableContextTokens(modelMeta: CloudModelDescriptor): number {
	return availableInputContextWindow(modelMeta.contextWindow, modelMeta.maxTokens);
}

export function availableContextTokensWithReserve(
	modelMeta: CloudModelDescriptor,
	systemReserveTokens: number,
): number {
	return availableInputContextWindowWithReserve(
		modelMeta.contextWindow,
		modelMeta.maxTokens,
		systemReserveTokens,
	);
}

export interface BotContextWindowBudget {
	hasWindow: boolean;
	ok: boolean;
	contextWindow: number;
	maxTokens: number;
	reserveTokens: number;
	headroomTokens: number;
	availableInputTokens: number;
}

/**
 * Model-aware Bot context-window admission check: reserves `maxTokens` plus the actual fixed
 * persona tokens + actual selected tool schema tokens, and requires positive remaining headroom
 * for active history, queued inputs, and the next message. Human conversations keep the fixed
 * `4096` reserve untouched.
 */
export function evaluateBotContextWindowBudget(
	modelMeta: CloudModelDescriptor | null,
	reserveTokens: number,
): BotContextWindowBudget {
	const reserve = Number.isFinite(reserveTokens) ? Math.max(0, Math.trunc(reserveTokens)) : 0;
	if (!modelMeta || !Number.isFinite(modelMeta.contextWindow) || modelMeta.contextWindow <= 0) {
		return {
			hasWindow: false,
			ok: true,
			contextWindow: 0,
			maxTokens: 0,
			reserveTokens: reserve,
			headroomTokens: 0,
			availableInputTokens: 0,
		};
	}
	const contextWindow = Math.max(0, Math.trunc(modelMeta.contextWindow));
	const maxTokens = Number.isFinite(modelMeta.maxTokens) ? Math.max(0, Math.trunc(modelMeta.maxTokens)) : 0;
	const headroomTokens = contextWindow - maxTokens - reserve;
	return {
		hasWindow: true,
		ok: headroomTokens > 0,
		contextWindow,
		maxTokens,
		reserveTokens: reserve,
		headroomTokens,
		availableInputTokens: Math.max(0, headroomTokens),
	};
}

export interface BotCompactionPolicyBudget {
	reserveTokens: number;
	keepRecentTokens: number;
	backgroundTokens: number;
	effectiveInputTokens: number;
	triggerBudgetTokens: number;
	blockingThresholdTokens: number;
}

/**
 * Derives Pi Durable compaction settings for a Bot conversation from the effective available input
 * budget `contextWindow - outputReserve - contextReserveTokens` instead of blind `16,384`/`20,000`
 * defaults. Pi Durable compares its own `estimateContext` tokens (which include the persisted
 * `pi.system` baseline) against `contextWindow - reserveTokens`, so `piSystemBaselineTokens` is
 * added to the trigger budget to keep the blocking threshold aligned with the conservative Bot
 * input budget.
 */
export function deriveBotCompactionPolicy(params: {
	contextWindow: number;
	maxTokens: number;
	effectiveInputTokens: number;
	piSystemBaselineTokens: number;
}): BotCompactionPolicyBudget {
	const nonNeg = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0);
	const contextWindow = nonNeg(params.contextWindow);
	const effectiveInputTokens = nonNeg(params.effectiveInputTokens);
	const piSystemBaselineTokens = nonNeg(params.piSystemBaselineTokens);
	const triggerBudgetTokens = Math.min(
		Math.floor(effectiveInputTokens * 0.75),
		Math.max(Math.floor(effectiveInputTokens * 0.25), effectiveInputTokens - 32_000),
	);
	const blockingThresholdTokens = piSystemBaselineTokens + triggerBudgetTokens;
	const reserveTokens = Math.max(0, contextWindow - blockingThresholdTokens);
	const keepRecentTokens = Math.min(
		DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
		Math.max(0, Math.floor(effectiveInputTokens * 0.25)),
	);
	const backgroundTokens = Math.min(32_768, Math.max(0, Math.floor(effectiveInputTokens * 0.125)));
	return {
		reserveTokens,
		keepRecentTokens,
		backgroundTokens,
		effectiveInputTokens,
		triggerBudgetTokens,
		blockingThresholdTokens,
	};
}

export function assertBotContextWindowInputRoom(
	modelMeta: CloudModelDescriptor | null,
	reserveTokens: number,
): BotContextWindowBudget {
	const budget = evaluateBotContextWindowBudget(modelMeta, reserveTokens);
	if (budget.hasWindow && !budget.ok) {
		throw new AdmissionError(
			400,
			"prompt_budget_exceeded",
			`Model context window (${budget.contextWindow} est. tokens) cannot fit max output (${budget.maxTokens}) plus Bot system reserve (${budget.reserveTokens}: persona + selected tool schemas)`,
			{
				reason: "context_window_insufficient",
				contextWindow: budget.contextWindow,
				maxTokens: budget.maxTokens,
				reserveTokens: budget.reserveTokens,
				availableInputTokens: budget.availableInputTokens,
				headroomTokens: budget.headroomTokens,
			},
		);
	}
	return budget;
}

export function assertFitsContextWindowTokens(
	estimatedTokens: number,
	modelMeta: CloudModelDescriptor | null,
	existingTokens = 0,
	systemReserveTokens = CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS,
): void {
	if (!modelMeta || !Number.isFinite(modelMeta.contextWindow) || modelMeta.contextWindow <= 0) {
		return;
	}
	const estTokens = Math.max(0, Math.trunc(estimatedTokens)) + Math.max(0, Math.trunc(existingTokens));
	const available = availableInputContextWindowWithReserve(
		modelMeta.contextWindow,
		modelMeta.maxTokens,
		systemReserveTokens,
	);
	if (estTokens > available) {
		throw new AdmissionError(
			413,
			"message_exceeds_context_window",
			`Estimated prompt tokens (${estTokens}) exceed model context window budget (${available})`,
			{
				estimatedTokens: estTokens,
				availableTokens: available,
				contextWindow: modelMeta.contextWindow,
				systemReserveTokens,
			},
		);
	}
}

export function assertFitsContextWindow(
	utf8Bytes: number,
	modelMeta: CloudModelDescriptor | null,
	existingTokens = 0,
	imageCount = 0,
	systemReserveTokens = CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS,
): void {
	assertFitsContextWindowTokens(
		estimatePromptTokens(utf8Bytes, imageCount),
		modelMeta,
		existingTokens,
		systemReserveTokens,
	);
}

export function estimateActiveContextBytes(messages: readonly Message[]): number {
	return utf8ByteLength(JSON.stringify(messages));
}

export function estimateActiveContextTokens(
	messages: readonly Message[],
	opts?: { excludeSystemBaseline?: boolean },
): number {
	if (messages.length === 0) return 0;
	let nonImageTextBytes = 0;
	let imageCount = 0;
	for (const msg of messages) {
		if (opts?.excludeSystemBaseline === true && msg.role === "system") continue;
		if (msg.role === "user") {
			const m = measureContentForTokenEstimate(msg.content);
			nonImageTextBytes += m.nonImageTextBytes;
			imageCount += m.imageCount;
		} else if (msg.role === "toolResult") {
			const m = measureContentForTokenEstimate(msg.content);
			nonImageTextBytes += m.nonImageTextBytes + utf8ByteLength(msg.toolName ?? "");
			imageCount += m.imageCount;
		} else if (msg.role === "assistant") {
			const m = measureContentForTokenEstimate(msg.content);
			nonImageTextBytes += m.nonImageTextBytes;
			imageCount += m.imageCount;
		} else {
			nonImageTextBytes += utf8ByteLength(JSON.stringify(msg));
		}
	}
	return estimatePromptTokens(nonImageTextBytes, imageCount);
}

function isCompactionCutCandidate(contributions: readonly (readonly Message[])[], index: number): boolean {
	const first = contributions[index]?.[0];
	if (first?.role === "assistant") return true;
	if (first?.role !== "user") return false;
	let calls = new Set<string>();
	for (let before = index - 1; before >= 0; before--) {
		const contrib = contributions[before]!;
		let assistant: Message | undefined;
		for (let j = contrib.length - 1; j >= 0; j--) {
			if (contrib[j]!.role === "assistant") {
				assistant = contrib[j];
				break;
			}
		}
		if (assistant === undefined || assistant.role !== "assistant") continue;
		calls = new Set(
			assistant.content.flatMap((content) => (content.type === "toolCall" ? [content.id] : [])),
		);
		break;
	}
	if (calls.size === 0) return true;
	for (let after = index; after < contributions.length; after++) {
		const contrib = contributions[after]!;
		for (let position = 0; position < contrib.length; position++) {
			const message = contrib[position]!;
			if (message.role === "assistant" && (after > index || position > 0)) return true;
			if (message.role === "toolResult" && calls.has(message.toolCallId)) return false;
		}
	}
	return true;
}

/** Mirrors `@earendil-works/pi-durable` `selectCut(view, keepRecentTokens)` exactly. */
export function selectCompactionCutIndex(view: ContextView, keepRecentTokens: number): number | undefined {
	const { contributions } = view;
	const start = view.head === undefined ? 0 : 1;
	const candidates: number[] = [];
	for (let index = start; index < contributions.length; index++) {
		if (isCompactionCutCandidate(contributions, index)) {
			candidates.push(index);
		}
	}
	let kept = 0;
	let cut: number | undefined;
	for (let index = contributions.length - 1; index >= start; index--) {
		for (const message of contributions[index]!) {
			kept += estimateMessageTokens(message);
		}
		if (kept < keepRecentTokens) continue;
		cut = candidates.find((candidate) => candidate >= index) ?? candidates.at(-1);
		break;
	}
	if (cut === undefined) return undefined;
	for (let index = start; index < cut; index++) {
		if (contributions[index]!.length > 0) return cut;
	}
	return undefined;
}

export function hasCompactableCut(view: ContextView, keepRecentTokens: number): boolean {
	return selectCompactionCutIndex(view, keepRecentTokens) !== undefined;
}

function computeKeepRecentTokensForByteCap(
	view: ContextView,
	maxKeepRecentBytes: number,
	defaultKeepRecentTokens: number,
): number {
	const { contributions } = view;
	const start = view.head === undefined ? 0 : 1;
	let keptBytes = 0;
	let keptTokens = 0;
	for (let index = contributions.length - 1; index >= start; index--) {
		const contrib = contributions[index]!;
		const entryBytes = contrib.length > 0 ? utf8ByteLength(JSON.stringify(contrib)) : 0;
		if (keptBytes + entryBytes > maxKeepRecentBytes) {
			return Math.min(defaultKeepRecentTokens, Math.max(0, Math.trunc(keptTokens)));
		}
		keptBytes += entryBytes;
		for (const message of contrib) {
			keptTokens += estimateMessageTokens(message);
		}
	}
	return defaultKeepRecentTokens;
}

/**
 * Computes a byte-aware `keepRecentTokens` for Pi Durable compaction so image-heavy, low-token
 * conversations (e.g. 8 × 512 KiB images ≈ 11k tokens << default 20k `keepRecentTokens`) still
 * select a real compaction cut and reclaim active context bytes well below `4 MiB` (Opus P1-1).
 */
export function computeByteAwareKeepRecentTokens(
	view: ContextView,
	opts: { reason: "proactive" | "manual"; defaultKeepRecentTokens?: number },
): number {
	const defaultTokens = opts.defaultKeepRecentTokens ?? DEFAULT_COMPACTION_KEEP_RECENT_TOKENS;
	const activeBytes = estimateActiveContextBytes(view.messages);

	if (opts.reason === "proactive") {
		if (activeBytes < BYTE_COMPACTION_TRIGGER_BYTES) {
			return defaultTokens;
		}
		const candidate = computeKeepRecentTokensForByteCap(
			view,
			PROACTIVE_COMPACT_KEEP_RECENT_BYTES,
			defaultTokens,
		);
		if (selectCompactionCutIndex(view, candidate) !== undefined) {
			return candidate;
		}
		if (selectCompactionCutIndex(view, 0) !== undefined) {
			return 0;
		}
		return candidate;
	}

	// Manual compaction: ensure large byte-heavy contexts always reclaim bytes cleanly
	if (activeBytes >= MANUAL_COMPACT_HIGH_WATER_BYTES) {
		const candidate = computeKeepRecentTokensForByteCap(
			view,
			MANUAL_COMPACT_HIGH_KEEP_BYTES,
			defaultTokens,
		);
		if (selectCompactionCutIndex(view, candidate) !== undefined) {
			return candidate;
		}
		if (selectCompactionCutIndex(view, 0) !== undefined) {
			return 0;
		}
		return candidate;
	}

	if (activeBytes >= PROACTIVE_COMPACT_KEEP_RECENT_BYTES) {
		const candidate = computeKeepRecentTokensForByteCap(
			view,
			PROACTIVE_COMPACT_KEEP_RECENT_BYTES,
			defaultTokens,
		);
		if (selectCompactionCutIndex(view, candidate) !== undefined) {
			return candidate;
		}
		const halfCandidate = computeKeepRecentTokensForByteCap(
			view,
			Math.floor(activeBytes / 2),
			defaultTokens,
		);
		if (selectCompactionCutIndex(view, halfCandidate) !== undefined) {
			return halfCandidate;
		}
		if (selectCompactionCutIndex(view, 0) !== undefined) {
			return 0;
		}
		return candidate;
	}

	if (activeBytes >= 512 * KiB && selectCompactionCutIndex(view, defaultTokens) === undefined) {
		const halfCandidate = computeKeepRecentTokensForByteCap(
			view,
			Math.floor(activeBytes / 2),
			defaultTokens,
		);
		if (selectCompactionCutIndex(view, halfCandidate) !== undefined) {
			return halfCandidate;
		}
	}

	return defaultTokens;
}

export async function normalizePostMessageBody(rawBody: PostMessageBody): Promise<NormalizedPostMessage> {
	if (!rawBody || typeof rawBody !== "object") {
		throw new AdmissionError(400, "bad_request", "Request body must be a JSON object");
	}
	const reqIdCheck = validateRequestId(rawBody.requestId);
	if (!reqIdCheck.ok) {
		throw new AdmissionError(400, "invalid_request_id", reqIdCheck.message);
	}
	const requestId = reqIdCheck.value;

	const modeRaw = rawBody.delivery ?? rawBody.mode ?? "followUp";
	let whenBusy: "steer" | "followUp";
	if (modeRaw === "steer") {
		whenBusy = "steer";
	} else if (modeRaw === "prompt" || modeRaw === "followUp" || modeRaw === "follow_up") {
		whenBusy = "followUp";
	} else {
		throw new AdmissionError(400, "invalid_mode", `Unsupported message mode: ${String(modeRaw)}`);
	}

	const blocks: Array<TextContent | ImageContent> = [];
	let imageCount = 0;

	const primaryContent = rawBody.message !== undefined ? rawBody.message : rawBody.content;
	if (primaryContent !== undefined) {
		if (typeof primaryContent === "string") {
			const clean = sanitizeWellFormed(primaryContent);
			if (clean.length > 0) blocks.push({ type: "text", text: clean });
		} else if (Array.isArray(primaryContent)) {
			for (const item of primaryContent) {
				if (!item || typeof item !== "object") {
					throw new AdmissionError(400, "bad_request", "Invalid content block");
				}
				if (item.type === "text" && typeof item.text === "string") {
					const clean = sanitizeWellFormed(item.text);
					if (clean.length > 0) blocks.push({ type: "text", text: clean });
				} else if (item.type === "image") {
					imageCount++;
					if (imageCount > MAX_IMAGES_PER_MESSAGE) {
						throw new AdmissionError(
							400,
							"too_many_images",
							`At most ${MAX_IMAGES_PER_MESSAGE} images per message are allowed`,
						);
					}
					blocks.push(validateUserImage(item as PostMessageImageInput));
				} else {
					throw new AdmissionError(400, "bad_request", `Unsupported content block type: ${String((item as { type?: unknown }).type)}`);
				}
			}
		} else {
			throw new AdmissionError(400, "bad_request", "message/content must be a string or block array");
		}
	}

	if (typeof rawBody.text === "string") {
		const clean = sanitizeWellFormed(rawBody.text);
		if (clean.length > 0) blocks.push({ type: "text", text: clean });
	}

	if (Array.isArray(rawBody.images)) {
		for (const img of rawBody.images) {
			imageCount++;
			if (imageCount > MAX_IMAGES_PER_MESSAGE) {
				throw new AdmissionError(
					400,
					"too_many_images",
					`At most ${MAX_IMAGES_PER_MESSAGE} images per message are allowed`,
				);
			}
			blocks.push(validateUserImage(img));
		}
	}

	if (blocks.length === 0) {
		throw new AdmissionError(400, "empty_message", "Message must include non-empty text or at least one image");
	}

	const content: UserInput =
		blocks.length === 1 && blocks[0]!.type === "text" ? blocks[0]!.text : blocks;

	const canonicalWireBytes = computeCanonicalUserWireBytes(content);
	const rawContentBytes = utf8ByteLength(JSON.stringify(content));
	const { nonImageTextBytes, imageCount: measuredImages } = measureContentForTokenEstimate(content);
	const estimatedTokens = estimatePromptTokens(nonImageTextBytes, measuredImages);
	const serializedMessageBytes = estimateSerializedUserMessageBytes(content);
	const bodyHash = await sha256Hex(JSON.stringify({ mode: whenBusy, content }));

	return {
		requestId,
		content,
		whenBusy,
		bodyHash,
		canonicalWireBytes,
		rawContentBytes,
		nonImageTextBytes,
		imageCount: measuredImages,
		estimatedTokens,
		serializedMessageBytes,
	};
}

export interface AdmitMessageResult {
	submissionId: SubmissionId;
	deduplicated: boolean;
	queued: boolean;
}

/**
 * Atomic message admission inside ONE `conversation.commit(...)` (RFC-010 §4.2.2 item 2):
 * 1. Checks `PikaAdmissionDoc.sealed` (`409 conversation_sealed`).
 * 2. Deduplicates against 64-entry FIFO + `tx.submissionByRequest` (`409 idempotency_key_conflict`).
 * 3. Enforces idle combined placement cap vs busy `512 KiB` single queued item cap.
 * 4. Calls `conversation.admit(tx, { ...sub, onAbort: "keep" })` before any table writes.
 * 5. Post-`admit`, measures EXACT `JSON.stringify(inbox.items)` bytes (`<= 8` items, `<= 896 KiB` user,
 *    `<= 1 MiB` total), throwing `429 inbox_full` to roll back `admit` on overflow.
 * 6. Updates `PikaAdmissionDoc` FIFO, increments `userTakeoverEpoch`, clears `pausedTaskId`.
 */
export async function admitMessageAtomically(
	conversation: Conversation,
	msg: NormalizedPostMessage,
	modelMeta: CloudModelDescriptor | null,
	chordCtx: Context,
	opts?: {
		contextReserveTokens?: number;
		activeContextTokens?: number;
	},
): Promise<AdmitMessageResult> {
	return conversation.commit(async (tx) => {
		const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
		if (adm.sealed) {
			throw new AdmissionError(409, "conversation_sealed", "Conversation is sealed and read-only");
		}

		// 1. Check 64-entry FIFO cache FIRST (idempotency replay precedes dynamic model/quota checks; Astra P2-07)
		const fifoMatch = adm.entries.find((e) => e.requestId === msg.requestId);
		if (fifoMatch) {
			if (fifoMatch.bodyHash === msg.bodyHash) {
				return {
					submissionId: fifoMatch.submissionId as SubmissionId,
					deduplicated: true,
					queued: false,
				};
			}
			throw new AdmissionError(
				409,
				"idempotency_key_conflict",
				"requestId was already used with a different message body",
			);
		}

		// 2. FIFO miss: check durable submissions table BEFORE any dynamic checks or table writes!
		const existingSub = await tx.submissionByRequest(ROOT_CONVERSATION_ID, msg.requestId);
		if (existingSub !== undefined) {
			throw new AdmissionError(
				409,
				"idempotency_key_conflict",
				"requestId was already used in an earlier submission",
			);
		}

		// 3. Apply wire-byte and context-window token checks strictly to genuinely NEW submissions (Opus P1-2 + Astra P2-07)
		if (msg.canonicalWireBytes > MAX_USER_WIRE_BYTES) {
			throw new AdmissionError(
				413,
				"message_too_large",
				`Canonical message wire size (${msg.canonicalWireBytes} B) exceeds ${MAX_USER_WIRE_BYTES} B limit`,
			);
		}
		const contextReserveTokens = opts?.contextReserveTokens;
		const activeContextTokens =
			contextReserveTokens !== undefined ? Math.max(0, Math.trunc(opts?.activeContextTokens ?? 0)) : 0;
		if (contextReserveTokens !== undefined) {
			assertBotContextWindowInputRoom(modelMeta, contextReserveTokens);
			assertFitsContextWindowTokens(msg.estimatedTokens, modelMeta, activeContextTokens, contextReserveTokens);
		} else {
			assertFitsContextWindowTokens(msg.estimatedTokens, modelMeta);
		}

		const inbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
		const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
		const isBusy = live.run !== undefined;

		if (!isBusy) {
			// Idle or post-failed-run: admitting immediately triggers the final boundary placing
			// kept `inbox.items` alongside this message!
			const keptUserItems = inbox.items.filter((i) => i.mode !== "write");
			const keptBytes = keptUserItems.length > 0 ? utf8ByteLength(JSON.stringify(keptUserItems)) : 0;
			if (keptBytes + msg.canonicalWireBytes > MAX_USER_WIRE_BYTES) {
				throw new AdmissionError(
					413,
					"message_too_large",
					"Combined pending inbox + new message exceeds 1.5 MiB placement ceiling",
				);
			}
			if (contextReserveTokens !== undefined) {
				assertFitsContextWindowTokens(
					estimateInboxItemsTokens(keptUserItems) + msg.estimatedTokens,
					modelMeta,
					activeContextTokens,
					contextReserveTokens,
				);
			} else {
				assertFitsContextWindowTokens(estimateInboxItemsTokens(keptUserItems) + msg.estimatedTokens, modelMeta);
			}
		} else {
			// Will queue into `pi.inbox`: single queued item must fit <= 512 KiB encoded!
			const estItem = {
				id: 999_999_999,
				mode: msg.whenBusy,
				content: msg.content,
				onAbort: "keep",
			};
			const itemBytes = utf8ByteLength(JSON.stringify(estItem));
			if (itemBytes > MAX_QUEUED_ITEM_BYTES) {
				throw new AdmissionError(
					413,
					"queued_message_too_large",
					`Queued message (${itemBytes} B) exceeds ${MAX_QUEUED_ITEM_BYTES} B limit`,
				);
			}
			if (contextReserveTokens !== undefined) {
				const queuedUserItems = inbox.items.filter((i) => i.mode !== "write");
				assertFitsContextWindowTokens(
					estimateInboxItemsTokens(queuedUserItems) + msg.estimatedTokens,
					modelMeta,
					activeContextTokens,
					contextReserveTokens,
				);
			}
		}

		// 4. Admit with explicit `onAbort: "keep"` strictly before any table writes
		const submissionId = await conversation.admit(tx, {
			type: "input",
			requestId: msg.requestId,
			content: msg.content,
			whenBusy: msg.whenBusy,
			onAbort: "keep",
		});

		// 5. Post-admit exact `InboxDoc.items` measurement in the SAME tx (rolls back `admit` on throw!),
		//    reserving 1 slot + `64 KiB` for each in-flight non-blocking compaction (Astra P1-02)!
		const updatedLive = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
		const updatedInbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
		const reservedCompactionSlots = (updatedLive.compactions ?? []).filter((c) => !c.blocking).length;
		const reservedCompactionBytes = reservedCompactionSlots * MAX_COMPACTION_SUMMARY_BYTES;
		const totalInboxBytes = utf8ByteLength(JSON.stringify(updatedInbox.items));
		const userItems = updatedInbox.items.filter((i) => i.mode !== "write");
		const userInboxBytes = utf8ByteLength(JSON.stringify(userItems));
		if (
			updatedInbox.items.length + reservedCompactionSlots > MAX_INBOX_ITEMS ||
			userInboxBytes > MAX_USER_INBOX_BYTES ||
			totalInboxBytes + reservedCompactionBytes > MAX_TOTAL_INBOX_BYTES
		) {
			throw new AdmissionError(429, "inbox_full", "Conversation inbox capacity exceeded", {
				itemCount: updatedInbox.items.length,
				reservedCompactionSlots,
				userInboxBytes,
				totalInboxBytes,
				reservedCompactionBytes,
			});
		}

		// 6. Record FIFO entry (<= 64), bump userTakeoverEpoch, clear pausedTaskId
		adm.entries.push({
			requestId: msg.requestId,
			bodyHash: msg.bodyHash,
			submissionId: Number(submissionId),
		});
		while (adm.entries.length > MAX_ADMISSION_FIFO) {
			adm.entries.shift();
		}
		adm.userTakeoverEpoch += 1;
		adm.pausedTaskId = null;

		return {
			submissionId,
			deduplicated: false,
			queued: isBusy,
		};
	}, chordCtx);
}

/**
 * Atomic control-plane pause recovery via `continue` (RFC-010 §4.2.2 item 3):
 * Verifies ALL eligibility predicates inside ONE `conversation.commit`:
 * - `!adm.sealed`
 * - `live.run == null`
 * - `adm.pausedTaskId !== null`
 * - `adm.userAbortedTaskId !== adm.pausedTaskId`
 * - `(live.runFailure?.taskId === adm.pausedTaskId && live.runFailure?.detail?.includes(PIKA_CONTROL_PLANE_UNAVAILABLE)) || inbox.items.length > 0`
 */
export async function admitPauseRecoveryContinue(
	conversation: Conversation,
	capturedPauseEpoch: number,
	chordCtx: Context,
): Promise<{ resumed: boolean; submissionId?: SubmissionId }> {
	return conversation.commit(async (tx) => {
		const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
		const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
		const inbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);

		const pausedTaskId = adm.pausedTaskId;
		if (
			adm.sealed ||
			live.run !== undefined ||
			pausedTaskId === null ||
			adm.userAbortedTaskId === pausedTaskId
		) {
			adm.pausedTaskId = null;
			return { resumed: false };
		}

		const failureMatches =
			live.runFailure !== undefined &&
			Number(live.runFailure.taskId) === pausedTaskId &&
			typeof live.runFailure.detail === "string" &&
			live.runFailure.detail.includes(PIKA_CONTROL_PLANE_UNAVAILABLE);
		const hasQueuedWork = inbox.items.length > 0;

		if (!failureMatches && !hasQueuedWork) {
			adm.pausedTaskId = null;
			return { resumed: false };
		}

		const requestId = `resume:${capturedPauseEpoch}:${pausedTaskId}`;
		const existing = await tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId);
		if (existing !== undefined) {
			adm.pausedTaskId = null;
			return { resumed: false };
		}

		const submissionId = await conversation.admit(tx, {
			type: "continue",
			requestId,
		});
		adm.pausedTaskId = null;
		return { resumed: true, submissionId };
	}, chordCtx);
}

// ---------------------------------------------------------------------------
// RFC-014 / RFC-015 / RFC-016 Unified Internal Admission & Bot Prompt Budget

const VALID_ADMISSION_KINDS = new Set<AdmissionKind>([
	"user_chat",
	"agent_event",
	"room_mention",
	"doc_batch",
	"webhook",
	"schedule",
	"approval_result",
	"wait_fired",
]);

const VALID_TRIGGER_KINDS = new Set<TriggerKind>([
	"owner_chat",
	"owner_doc_batch",
	"owner_schedule",
	"look_around",
	"room_mention_owner",
	"room_mention_non_owner",
	"external_webhook",
]);

const VALID_TRUST_CLASSES = new Set<TrustClass>(["owner_trusted", "untrusted_external"]);

export type BotPromptBudgetFailureReason = "persona_budget_exceeded" | "schema_budget_exceeded";

export type BotPromptBudgetOutcome =
	| {
			ok: true;
			fixedTokens: number;
			limitTokens: number;
			schemaTokens: number;
			schemaLimitTokens: number;
			remainingBytes: number;
			pinnedMemory: string | undefined;
			wasTruncated: boolean;
	  }
	| {
			ok: false;
			reason: BotPromptBudgetFailureReason;
			fixedTokens: number;
			limitTokens: number;
			schemaTokens: number;
			schemaLimitTokens: number;
	  };

function truncateUtf8Safe(text: string, maxBytes: number): string {
	const clean = sanitizeWellFormed(text);
	if (maxBytes <= 0) return "";
	if (utf8ByteLength(clean) <= maxBytes) return clean;
	const marker = "\n...[pinned memory truncated]";
	const markerBytes = utf8ByteLength(marker);
	if (markerBytes >= maxBytes) {
		// Fit prefix only when budget is tiny
		let lo = 0;
		let hi = clean.length;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			let slice = clean.slice(0, mid);
			if (slice.length > 0) {
				const last = slice.charCodeAt(slice.length - 1);
				if (last >= 0xd800 && last <= 0xdbff) slice = slice.slice(0, -1);
			}
			if (utf8ByteLength(slice) <= maxBytes) lo = mid;
			else hi = mid - 1;
		}
		let cut = clean.slice(0, lo);
		if (cut.length > 0) {
			const last = cut.charCodeAt(cut.length - 1);
			if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
		}
		return cut;
	}
	const targetBytes = maxBytes - markerBytes;
	let lo = 0;
	let hi = clean.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		let slice = clean.slice(0, mid);
		if (slice.length > 0) {
			const last = slice.charCodeAt(slice.length - 1);
			if (last >= 0xd800 && last <= 0xdbff) slice = slice.slice(0, -1);
		}
		if (utf8ByteLength(slice) <= targetBytes) lo = mid;
		else hi = mid - 1;
	}
	let cut = clean.slice(0, lo);
	if (cut.length > 0) {
		const last = cut.charCodeAt(cut.length - 1);
		if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
	}
	return `${cut}${marker}`;
}

export const PINNED_MEMORY_OPEN_TAG = "<pinned_memory>\n";
export const PINNED_MEMORY_CLOSE_TAG = "\n</pinned_memory>\n\n";

/** Shared exact pinned-memory message prefix used by both truncation math and content injection. */
export function formatPinnedMemoryBlock(pinnedMemory: string): string {
	return `${PINNED_MEMORY_OPEN_TAG}${pinnedMemory}${PINNED_MEMORY_CLOSE_TAG}`;
}

export const PINNED_MEMORY_WRAPPER_BYTES = utf8ByteLength(formatPinnedMemoryBlock(""));

/**
 * Validates the selected tool schema declarations against their own `12,288` estimated-token
 * ceiling (`BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS`), independent of the `4,096` persona/memory cap.
 */
export function checkBotFirstTurnSchemaBudget(toolSchemasBytes: number): {
	ok: boolean;
	schemaTokens: number;
	limitTokens: number;
} {
	const schemaBytes = Number.isFinite(toolSchemasBytes) ? Math.max(0, Math.trunc(toolSchemasBytes)) : 0;
	const schemaTokens = Math.ceil(schemaBytes / 3);
	return {
		ok: schemaTokens <= BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
		schemaTokens,
		limitTokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
	};
}

/**
 * Enforces the separated first-turn Bot prompt budgets (RFC-014 §4.1):
 * - Persona & memory allowance: `baseSystemPrompt + pinned language + SOUL.md + pinnedMemory`
 *   must fit within `4,096` estimated tokens (exact section tags/delimiters included in the byte
 *   inputs). Pinned memory truncates first to fit the remaining bytes (including the
 *   `<pinned_memory>` wrapper); if base + language + SOUL alone exceed `4,096`, fails with
 *   `persona_budget_exceeded`.
 * - Tool schema ceiling: selected registered tool schemas must fit within `12,288` estimated
 *   tokens (`BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS`), failing with `schema_budget_exceeded`.
 */
export function checkBotFirstTurnPromptBudget(params: {
	baseSystemBytes: number;
	toolSchemasBytes: number;
	soulMdBytes: number;
	pinnedMemory?: string;
}): BotPromptBudgetOutcome {
	const baseBytes = Number.isFinite(params.baseSystemBytes) ? Math.max(0, Math.trunc(params.baseSystemBytes)) : 0;
	const soulBytes = Number.isFinite(params.soulMdBytes) ? Math.max(0, Math.trunc(params.soulMdBytes)) : 0;
	const personaFixedBytes = baseBytes + soulBytes;
	const fixedTokens = Math.ceil(personaFixedBytes / 3);
	const schemaBudget = checkBotFirstTurnSchemaBudget(params.toolSchemasBytes);
	if (fixedTokens > BOT_PROMPT_BUDGET_TOKENS) {
		return {
			ok: false,
			reason: "persona_budget_exceeded",
			fixedTokens,
			limitTokens: BOT_PROMPT_BUDGET_TOKENS,
			schemaTokens: schemaBudget.schemaTokens,
			schemaLimitTokens: schemaBudget.limitTokens,
		};
	}
	if (!schemaBudget.ok) {
		return {
			ok: false,
			reason: "schema_budget_exceeded",
			fixedTokens,
			limitTokens: BOT_PROMPT_BUDGET_TOKENS,
			schemaTokens: schemaBudget.schemaTokens,
			schemaLimitTokens: schemaBudget.limitTokens,
		};
	}
	const remainingBytes = Math.max(0, BOT_PROMPT_BUDGET_TOKENS * 3 - personaFixedBytes);
	const availablePinnedContentBytes = Math.max(0, remainingBytes - PINNED_MEMORY_WRAPPER_BYTES);
	if (params.pinnedMemory === undefined || params.pinnedMemory.length === 0) {
		return {
			ok: true,
			fixedTokens,
			limitTokens: BOT_PROMPT_BUDGET_TOKENS,
			schemaTokens: schemaBudget.schemaTokens,
			schemaLimitTokens: schemaBudget.limitTokens,
			remainingBytes,
			pinnedMemory: params.pinnedMemory,
			wasTruncated: false,
		};
	}
	const cleanPinned = sanitizeWellFormed(params.pinnedMemory);
	if (availablePinnedContentBytes <= 0) {
		return {
			ok: true,
			fixedTokens,
			limitTokens: BOT_PROMPT_BUDGET_TOKENS,
			schemaTokens: schemaBudget.schemaTokens,
			schemaLimitTokens: schemaBudget.limitTokens,
			remainingBytes,
			pinnedMemory: "",
			wasTruncated: true,
		};
	}
	if (utf8ByteLength(cleanPinned) <= availablePinnedContentBytes) {
		return {
			ok: true,
			fixedTokens,
			limitTokens: BOT_PROMPT_BUDGET_TOKENS,
			schemaTokens: schemaBudget.schemaTokens,
			schemaLimitTokens: schemaBudget.limitTokens,
			remainingBytes,
			pinnedMemory: cleanPinned,
			wasTruncated: false,
		};
	}
	return {
		ok: true,
		fixedTokens,
		limitTokens: BOT_PROMPT_BUDGET_TOKENS,
		schemaTokens: schemaBudget.schemaTokens,
		schemaLimitTokens: schemaBudget.limitTokens,
		remainingBytes,
		pinnedMemory: truncateUtf8Safe(cleanPinned, availablePinnedContentBytes),
		wasTruncated: true,
	};
}

export interface NormalizedInternalAdmit {
	producer: string;
	occurrenceId: string;
	recipient: string;
	contentDigest: string;
	internalRequestId: string;
	admissionId: string | null;
	kind: AdmissionKind;
	triggerKind: TriggerKind;
	trustClass: TrustClass;
	projectId: string | null;
	targetDocId: string | null;
	targetRoom: string | null;
	hops?: number;
	botEpoch?: number;
	content: UserInput;
	whenBusy: "steer" | "followUp";
	canonicalWireBytes: number;
	exactQueuedItemBytes: number;
	estimatedTokens: number;
	serializedMessageBytes: number;
	pinnedMemory?: string;
}

export async function normalizeInternalAdmitBody(
	rawBody: InternalAdmitRequestBody,
	defaultRecipient: string,
): Promise<NormalizedInternalAdmit> {
	if (!rawBody || typeof rawBody !== "object") {
		throw new AdmissionError(400, "bad_request", "Internal admit body must be a JSON object");
	}
	const producer = typeof rawBody.producer === "string" ? rawBody.producer.trim() : "";
	const occurrenceId = typeof rawBody.occurrenceId === "string" ? rawBody.occurrenceId.trim() : "";
	const recipient =
		typeof rawBody.recipient === "string" && rawBody.recipient.trim().length > 0
			? rawBody.recipient.trim()
			: defaultRecipient;
	if (!producer || producer.length > 128) {
		throw new AdmissionError(400, "invalid_producer", "producer must be a non-empty string (<= 128 chars)");
	}
	if (!occurrenceId || occurrenceId.length > 256) {
		throw new AdmissionError(400, "invalid_occurrence_id", "occurrenceId must be a non-empty string (<= 256 chars)");
	}
	if (!recipient || recipient.length > 256) {
		throw new AdmissionError(400, "invalid_recipient", "recipient must be a non-empty string (<= 256 chars)");
	}
	if (!VALID_ADMISSION_KINDS.has(rawBody.kind)) {
		throw new AdmissionError(400, "invalid_admission_kind", `Unsupported admission kind: ${String(rawBody.kind)}`);
	}
	if (!VALID_TRIGGER_KINDS.has(rawBody.triggerKind)) {
		throw new AdmissionError(400, "invalid_trigger_kind", `Unsupported trigger kind: ${String(rawBody.triggerKind)}`);
	}
	if (!VALID_TRUST_CLASSES.has(rawBody.trustClass)) {
		throw new AdmissionError(400, "invalid_trust_class", `Unsupported trustClass: ${String(rawBody.trustClass)}`);
	}

	let botEpoch: number | undefined;
	if (rawBody.botEpoch !== undefined && rawBody.botEpoch !== null) {
		if (!Number.isSafeInteger(rawBody.botEpoch) || rawBody.botEpoch < 1) {
			throw new AdmissionError(400, "invalid_bot_epoch", "botEpoch must be a positive integer");
		}
		botEpoch = rawBody.botEpoch;
	}

	let hops: number | undefined;
	if (rawBody.hops !== undefined && rawBody.hops !== null) {
		if (
			typeof rawBody.hops !== "number" ||
			!Number.isSafeInteger(rawBody.hops) ||
			rawBody.hops < 0 ||
			rawBody.hops > MAX_ADMISSION_HOPS
		) {
			throw new AdmissionError(
				400,
				"invalid_hops",
				`hops must be an integer between 0 and ${MAX_ADMISSION_HOPS}`,
			);
		}
		hops = rawBody.hops;
	}

	const whenBusy: "steer" | "followUp" = rawBody.whenBusy === "steer" ? "steer" : "followUp";

	const blocks: Array<TextContent | ImageContent> = [];
	let imageCount = 0;
	const primaryContent = rawBody.message !== undefined ? rawBody.message : rawBody.content;
	if (primaryContent !== undefined) {
		if (typeof primaryContent === "string") {
			const clean = sanitizeWellFormed(primaryContent);
			if (clean.length > 0) blocks.push({ type: "text", text: clean });
		} else if (Array.isArray(primaryContent)) {
			for (const item of primaryContent) {
				if (!item || typeof item !== "object") {
					throw new AdmissionError(400, "bad_request", "Invalid content block");
				}
				if (item.type === "text" && typeof item.text === "string") {
					const clean = sanitizeWellFormed(item.text);
					if (clean.length > 0) blocks.push({ type: "text", text: clean });
				} else if (item.type === "image") {
					imageCount++;
					if (imageCount > MAX_IMAGES_PER_MESSAGE) {
						throw new AdmissionError(
							400,
							"too_many_images",
							`At most ${MAX_IMAGES_PER_MESSAGE} images per message are allowed`,
						);
					}
					blocks.push(validateUserImage(item as PostMessageImageInput));
				} else {
					throw new AdmissionError(
						400,
						"bad_request",
						`Unsupported content block type: ${String((item as { type?: unknown }).type)}`,
					);
				}
			}
		} else {
			throw new AdmissionError(400, "bad_request", "message/content must be a string or block array");
		}
	}

	if (typeof rawBody.text === "string") {
		const clean = sanitizeWellFormed(rawBody.text);
		if (clean.length > 0) blocks.push({ type: "text", text: clean });
	}
	if (Array.isArray(rawBody.images)) {
		for (const img of rawBody.images) {
			imageCount++;
			if (imageCount > MAX_IMAGES_PER_MESSAGE) {
				throw new AdmissionError(
					400,
					"too_many_images",
					`At most ${MAX_IMAGES_PER_MESSAGE} images per message are allowed`,
				);
			}
			blocks.push(validateUserImage(img));
		}
	}
	if (blocks.length === 0) {
		throw new AdmissionError(400, "empty_message", "Internal admission must include non-empty text or image content");
	}

	const content: UserInput = blocks.length === 1 && blocks[0]!.type === "text" ? blocks[0]!.text : blocks;
	const projectId =
		typeof rawBody.projectId === "string" && rawBody.projectId.trim().length > 0 ? rawBody.projectId.trim() : null;
	const targetDocId =
		typeof rawBody.targetDocId === "string" && rawBody.targetDocId.trim().length > 0 ? rawBody.targetDocId.trim() : null;
	const targetRoom =
		typeof rawBody.targetRoom === "string" && rawBody.targetRoom.trim().length > 0 ? rawBody.targetRoom.trim() : null;
	const admissionId =
		typeof rawBody.admissionId === "string" && rawBody.admissionId.trim().length > 0
			? rawBody.admissionId.trim().slice(0, 256)
			: null;

	const contentDigest =
		typeof rawBody.contentDigest === "string" && rawBody.contentDigest.trim().length > 0
			? rawBody.contentDigest.trim()
			: await sha256Hex(
					canonicalJsonString({
						kind: rawBody.kind,
						triggerKind: rawBody.triggerKind,
						trustClass: rawBody.trustClass,
						projectId,
						targetDocId,
						targetRoom,
						...(hops !== undefined ? { hops } : {}),
						botEpoch: botEpoch ?? null,
						content,
					}),
				);

	const keyHash = await sha256Hex(canonicalJsonString([producer, occurrenceId, recipient]));
	const internalRequestId = `pika-internal:admit:${keyHash.slice(0, 48)}`;

	const canonicalWireBytes = computeCanonicalUserWireBytes(content);
	const exactQueuedItemBytes = utf8ByteLength(
		JSON.stringify({
			id: 1,
			mode: whenBusy,
			content,
			onAbort: "keep",
		}),
	);
	const { nonImageTextBytes, imageCount: measuredImages } = measureContentForTokenEstimate(content);
	const estimatedTokens = estimatePromptTokens(nonImageTextBytes, measuredImages);
	const serializedMessageBytes = estimateSerializedUserMessageBytes(content);

	return {
		producer,
		occurrenceId,
		recipient,
		contentDigest,
		internalRequestId,
		admissionId,
		kind: rawBody.kind,
		triggerKind: rawBody.triggerKind,
		trustClass: rawBody.trustClass,
		projectId,
		targetDocId,
		targetRoom,
		hops,
		botEpoch,
		content,
		whenBusy,
		canonicalWireBytes,
		exactQueuedItemBytes,
		estimatedTokens,
		serializedMessageBytes,
		pinnedMemory: typeof rawBody.pinnedMemory === "string" ? rawBody.pinnedMemory : undefined,
	};
}

export interface AdmitInternalResult {
	admitted: boolean;
	deduplicated: boolean;
	discardedStaleEpoch: boolean;
	submissionId: string | null;
	queued: boolean;
	outcome: InternalReceiptOutcome;
	convMinEpoch?: number;
}

/**
 * Atomic Unified Internal Admission inside ONE `conversation.commit(...)` (RFC-015 §4.4, RFC-016 §3.1,
 * `InternalAdmissionInbox.tla` M5 receipt-before-seal, `BotPauseFence.tla`):
 * - Checks durable `PikaInternalReceiptDoc` BEFORE `sealed` / `released` (`M5`).
 * - Atomically enforces Bot pause-cutoff epoch (`Math.max(adm.convMinEpoch ?? 1, opts.hostConvMinEpoch ?? 1)`)
 *   INSIDE the same serialized Pi SQLite transaction so NO admission can commit after cutoff ACK!
 * - Enforces EXACT final serialized queued-item UTF-8 bytes (`<= 512 KiB` -> `413 queued_message_too_large`).
 * - Enforces unified inbox bounds (`<= 8` reserving `7+1` compaction slot, `<= 896 KiB` user, `<= 1 MiB` total -> `429 inbox_full`),
 *   rolling back BOTH `conversation.admit` and `PikaInternalReceiptDoc` atomically on throw!
 * - Commits receipt + submissionId + inbox row WITHOUT touching `userTakeoverEpoch` or the 64-entry public FIFO!
 */
export async function admitInternalAtomically(
	conversation: Conversation,
	msg: NormalizedInternalAdmit,
	opts: {
		modelMeta: CloudModelDescriptor | null;
		hostSealed: boolean;
		hostReleased: boolean;
		hostConvMinEpoch?: number;
		nowMs: number;
		contentOverride?: UserInput;
		contextReserveTokens?: number;
		activeContextTokens?: number;
	},
	chordCtx: Context,
): Promise<AdmitInternalResult> {
	const receiptDocKey = await makeInternalReceiptDocKey(msg.producer, msg.occurrenceId, msg.recipient);
	const effectiveContent = opts.contentOverride ?? msg.content;
	const exactQueuedItemBytes =
		opts.contentOverride !== undefined
			? utf8ByteLength(
					JSON.stringify({
						id: 1,
						mode: msg.whenBusy,
						content: effectiveContent,
						onAbort: "keep",
					}),
				)
			: msg.exactQueuedItemBytes;
	const canonicalWireBytes =
		opts.contentOverride !== undefined ? computeCanonicalUserWireBytes(effectiveContent) : msg.canonicalWireBytes;
	const estimatedTokens =
		opts.contentOverride !== undefined ? estimateUserInputTokens(effectiveContent) : msg.estimatedTokens;

	return conversation.commit(async (tx) => {
		// 1. M5 receipt-before-seal: check durable internal receipt BEFORE sealed / released!
		const receiptDoc = await tx.doc(PikaInternalReceiptDoc, ROOT_CONVERSATION_ID, receiptDocKey, receiptDocKey);
		if (receiptDoc.recorded) {
			if (receiptDoc.contentDigest === msg.contentDigest) {
				return {
					admitted: receiptDoc.outcome === "admitted",
					deduplicated: true,
					discardedStaleEpoch: receiptDoc.outcome === "discarded_stale_epoch",
					submissionId: receiptDoc.submissionId,
					queued: false,
					outcome: receiptDoc.outcome,
				};
			}
			throw new AdmissionError(
				409,
				"digest_mismatch",
				"Internal admission key was already recorded with a different contentDigest",
			);
		}

		// 2. Check released (410) / sealed (409) AFTER receipt check!
		const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
		if (opts.hostReleased) {
			throw new AdmissionError(410, "conversation_released", "Conversation has been released");
		}
		if (opts.hostSealed || adm.sealed) {
			throw new AdmissionError(409, "conversation_sealed", "Conversation is sealed and read-only");
		}

		// 2b. Atomic Pause cutoff check INSIDE the same serialized Pi SQLite transaction!
		const effectiveMinEpoch = Math.max(adm.convMinEpoch ?? 1, opts.hostConvMinEpoch ?? 1);
		if (msg.botEpoch !== undefined && msg.botEpoch < effectiveMinEpoch) {
			receiptDoc.recorded = true;
			receiptDoc.contentDigest = msg.contentDigest;
			receiptDoc.submissionId = null;
			receiptDoc.outcome = "discarded_stale_epoch";
			receiptDoc.admittedAt = Math.trunc(opts.nowMs);
			return {
				admitted: false,
				deduplicated: false,
				discardedStaleEpoch: true,
				submissionId: null,
				queued: false,
				outcome: "discarded_stale_epoch",
				convMinEpoch: effectiveMinEpoch,
			};
		}

		// 3. Exact final serialized queued-item UTF-8 byte cap (<= 512 KiB -> permanent 413!)
		if (exactQueuedItemBytes > MAX_QUEUED_ITEM_BYTES) {
			throw new AdmissionError(
				413,
				"queued_message_too_large",
				`Final serialized queued item (${exactQueuedItemBytes} B) exceeds ${MAX_QUEUED_ITEM_BYTES} B limit`,
				{ exactQueuedItemBytes, maxQueuedItemBytes: MAX_QUEUED_ITEM_BYTES },
			);
		}
		if (canonicalWireBytes > MAX_USER_WIRE_BYTES) {
			throw new AdmissionError(
				413,
				"message_too_large",
				`Canonical message wire size (${canonicalWireBytes} B) exceeds ${MAX_USER_WIRE_BYTES} B limit`,
			);
		}
		const contextReserveTokens = opts.contextReserveTokens;
		const activeContextTokens =
			contextReserveTokens !== undefined ? Math.max(0, Math.trunc(opts.activeContextTokens ?? 0)) : 0;
		if (contextReserveTokens !== undefined) {
			assertBotContextWindowInputRoom(opts.modelMeta, contextReserveTokens);
			assertFitsContextWindowTokens(estimatedTokens, opts.modelMeta, activeContextTokens, contextReserveTokens);
		} else {
			assertFitsContextWindowTokens(estimatedTokens, opts.modelMeta);
		}

		const inbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
		const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
		const isBusy = live.run !== undefined;

		if (!isBusy) {
			const keptUserItems = inbox.items.filter((i) => i.mode !== "write");
			const keptBytes = keptUserItems.length > 0 ? utf8ByteLength(JSON.stringify(keptUserItems)) : 0;
			if (keptBytes + canonicalWireBytes > MAX_USER_WIRE_BYTES) {
				throw new AdmissionError(
					413,
					"message_too_large",
					"Combined pending inbox + new internal admission exceeds 1.5 MiB placement ceiling",
				);
			}
			if (contextReserveTokens !== undefined) {
				assertFitsContextWindowTokens(
					estimateInboxItemsTokens(keptUserItems) + estimatedTokens,
					opts.modelMeta,
					activeContextTokens,
					contextReserveTokens,
				);
			} else {
				assertFitsContextWindowTokens(estimateInboxItemsTokens(keptUserItems) + estimatedTokens, opts.modelMeta);
			}
		} else if (contextReserveTokens !== undefined) {
			const queuedUserItems = inbox.items.filter((i) => i.mode !== "write");
			assertFitsContextWindowTokens(
				estimateInboxItemsTokens(queuedUserItems) + estimatedTokens,
				opts.modelMeta,
				activeContextTokens,
				contextReserveTokens,
			);
		}

		// 4. Admit with explicit `onAbort: "keep"` before any table writes
		const submissionId = await conversation.admit(tx, {
			type: "input",
			requestId: msg.internalRequestId,
			content: effectiveContent,
			whenBusy: msg.whenBusy,
			onAbort: "keep",
		});

		// 5. Post-admit exact verification in the SAME tx (rolls back admit & receipt on throw!)
		const updatedLive = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
		const updatedInbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);

		// Defense-in-depth exact check on actual added InboxItem bytes
		const addedItem = updatedInbox.items.find((i) => Number(i.id) === Number(submissionId));
		if (addedItem) {
			const actualItemBytes = utf8ByteLength(JSON.stringify(addedItem));
			if (actualItemBytes > MAX_QUEUED_ITEM_BYTES) {
				throw new AdmissionError(
					413,
					"queued_message_too_large",
					`Final serialized queued item (${actualItemBytes} B) exceeds ${MAX_QUEUED_ITEM_BYTES} B limit`,
					{ exactQueuedItemBytes: actualItemBytes, maxQueuedItemBytes: MAX_QUEUED_ITEM_BYTES },
				);
			}
		}

		const reservedCompactionSlots = (updatedLive.compactions ?? []).filter((c) => !c.blocking).length;
		const reservedCompactionBytes = reservedCompactionSlots * MAX_COMPACTION_SUMMARY_BYTES;
		const totalInboxBytes = utf8ByteLength(JSON.stringify(updatedInbox.items));
		const userItems = updatedInbox.items.filter((i) => i.mode !== "write");
		const userInboxBytes = utf8ByteLength(JSON.stringify(userItems));
		if (
			updatedInbox.items.length + reservedCompactionSlots > MAX_INBOX_ITEMS ||
			userInboxBytes > MAX_USER_INBOX_BYTES ||
			totalInboxBytes + reservedCompactionBytes > MAX_TOTAL_INBOX_BYTES
		) {
			throw new AdmissionError(429, "inbox_full", "Conversation inbox capacity exceeded", {
				itemCount: updatedInbox.items.length,
				reservedCompactionSlots,
				userInboxBytes,
				totalInboxBytes,
				reservedCompactionBytes,
			});
		}

		// 6. Commit durable receipt inside the SAME tx — NEVER bump `adm.userTakeoverEpoch` or touch `adm.entries`!
		receiptDoc.recorded = true;
		receiptDoc.contentDigest = msg.contentDigest;
		receiptDoc.submissionId = String(submissionId);
		receiptDoc.outcome = "admitted";
		receiptDoc.admittedAt = Math.trunc(opts.nowMs);

		if (msg.botEpoch !== undefined) {
			if (!adm.submissionEpochs) {
				adm.submissionEpochs = {};
			}
			adm.submissionEpochs[String(submissionId)] = Math.trunc(msg.botEpoch);
		}
		if (!adm.submissionContexts) {
			adm.submissionContexts = {};
		}
		const preservesHopsWhenOmitted = msg.kind === "approval_result" || msg.kind === "wait_fired";
		const submissionHops =
			msg.hops !== undefined ? Math.trunc(msg.hops) : preservesHopsWhenOmitted ? null : 0;
		adm.submissionContexts[String(submissionId)] = {
			botEpoch: msg.botEpoch !== undefined ? Math.trunc(msg.botEpoch) : null,
			triggerKind: msg.triggerKind,
			targetDocId: msg.targetDocId,
			targetRoom: msg.targetRoom,
			hops: submissionHops,
			admissionId: msg.admissionId,
		};
		// Prune old completed epoch/context mappings while keeping active & queued ones
		const keepIds = new Set<string>([
			...updatedInbox.items.map((i) => String(i.id)),
			...(updatedLive.run?.inputs ?? []).map((id) => String(id)),
			String(submissionId),
		]);
		if (adm.submissionEpochs) {
			const keys = Object.keys(adm.submissionEpochs);
			if (keys.length > 128) {
				for (const k of keys) {
					if (!keepIds.has(k) && Object.keys(adm.submissionEpochs).length > 128) {
						delete adm.submissionEpochs[k];
					}
				}
			}
		}
		{
			const ctxKeys = Object.keys(adm.submissionContexts);
			if (ctxKeys.length > 128) {
				for (const k of ctxKeys) {
					if (!keepIds.has(k) && Object.keys(adm.submissionContexts).length > 128) {
						delete adm.submissionContexts[k];
					}
				}
			}
		}

		return {
			admitted: true,
			deduplicated: false,
			discardedStaleEpoch: false,
			submissionId: String(submissionId),
			queued: isBusy,
			outcome: "admitted",
			convMinEpoch: effectiveMinEpoch,
		};
	}, chordCtx);
}

/**
 * Atomically advances `PikaAdmissionDoc.convMinEpoch = Math.max(adm.convMinEpoch ?? 1, abortEpoch)`,
 * resolves the issuing botEpoch of any active running turn, and purges stale queued inbox items
 * with `botEpoch < abortEpoch` inside ONE `conversation.commit` (BotPauseFence.tla).
 */
export async function fenceBotInboxAndInspectRun(
	conversation: Conversation,
	abortEpoch: number,
	fallbackActiveTurnBotEpoch: number | null,
	chordCtx: Context,
): Promise<{
	hasLiveRun: boolean;
	liveRunTaskId: number | null;
	runningTurnEpoch: number | null;
	shouldAbortRun: boolean;
	purgedQueuedCount: number;
	convMinEpoch: number;
}> {
	return conversation.commit(async (tx) => {
		const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
		adm.convMinEpoch = Math.max(adm.convMinEpoch ?? 1, Math.trunc(abortEpoch));
		const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
		const inbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
		const epochMap = adm.submissionEpochs ?? {};

		// Purge stale queued items whose recorded botEpoch < abortEpoch (preserving newer >= abortEpoch!)
		let purgedQueuedCount = 0;
		const keptItems: InboxItem[] = [];
		for (const item of inbox.items) {
			if (item.mode !== "write") {
				const itemEpoch = epochMap[String(item.id)];
				if (typeof itemEpoch === "number" && itemEpoch < abortEpoch) {
					purgedQueuedCount++;
					delete epochMap[String(item.id)];
					if (adm.submissionContexts) {
						delete adm.submissionContexts[String(item.id)];
					}
					continue;
				}
			}
			keptItems.push(item);
		}
		if (purgedQueuedCount > 0) {
			inbox.items = keptItems;
		}

		const hasLiveRun = live.run !== undefined;
		const liveRunTaskId = live.run !== undefined ? Number(live.run.taskId) : null;
		let runningTurnEpoch: number | null = null;
		if (hasLiveRun && live.run) {
			let resolved: number | null = null;
			for (const inputId of live.run.inputs ?? []) {
				const ep = epochMap[String(inputId)];
				if (typeof ep === "number") {
					resolved = resolved === null ? ep : Math.max(resolved, ep);
				}
			}
			runningTurnEpoch = resolved ?? fallbackActiveTurnBotEpoch;
		}

		const shouldAbortRun = hasLiveRun && (runningTurnEpoch ?? 0) < abortEpoch;
		if (shouldAbortRun && liveRunTaskId !== null) {
			adm.pausedTaskId = null;
		}

		return {
			hasLiveRun,
			liveRunTaskId,
			runningTurnEpoch,
			shouldAbortRun,
			purgedQueuedCount,
			convMinEpoch: adm.convMinEpoch,
		};
	}, chordCtx);
}
