import type { Context } from "@earendil-works/chord/context";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	type ContextView,
	type Conversation,
	defineDoc,
	InboxDoc,
	type InboxItem,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	type SubmissionId,
	type UserInput,
} from "@earendil-works/pi-durable";
import { sha256Hex, utf8ByteLength } from "./auth.ts";
import { sanitizeWellFormed, validateRequestId } from "./limits.ts";
import {
	BYTE_COMPACTION_TRIGGER_BYTES,
	type CloudModelDescriptor,
	DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
	IMAGE_TOKEN_COST_ESTIMATE,
	KiB,
	MANUAL_COMPACT_HIGH_KEEP_BYTES,
	MANUAL_COMPACT_HIGH_WATER_BYTES,
	MAX_ADMISSION_FIFO,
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
	USER_ENVELOPE_HEADROOM_BYTES,
} from "./types.ts";

export { IMAGE_TOKEN_COST_ESTIMATE };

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
 * Computes available input tokens for a model after reserving output `maxTokens` and
 * fixed `4096`-token system prompt headroom — matching Rust
 * `available_input_context_window(context_window, max_tokens)` exactly (RFC-010 P1-02).
 */
export function availableInputContextWindow(contextWindow: number, maxTokens: number): number {
	const ctxWin = Number.isFinite(contextWindow) ? Math.max(0, Math.trunc(contextWindow)) : 0;
	const maxOut = Number.isFinite(maxTokens) ? Math.max(0, Math.trunc(maxTokens)) : 0;
	return Math.max(0, ctxWin - maxOut - CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS);
}

/**
 * Computes available input tokens for a model descriptor.
 */
export function availableContextTokens(modelMeta: CloudModelDescriptor): number {
	return availableInputContextWindow(modelMeta.contextWindow, modelMeta.maxTokens);
}

export function assertFitsContextWindowTokens(
	estimatedTokens: number,
	modelMeta: CloudModelDescriptor | null,
	existingTokens = 0,
): void {
	if (!modelMeta || !Number.isFinite(modelMeta.contextWindow) || modelMeta.contextWindow <= 0) {
		return;
	}
	const estTokens = Math.max(0, Math.trunc(estimatedTokens)) + Math.max(0, Math.trunc(existingTokens));
	const available = availableContextTokens(modelMeta);
	if (estTokens > available) {
		throw new AdmissionError(
			413,
			"message_exceeds_context_window",
			`Estimated prompt tokens (${estTokens}) exceed model context window budget (${available})`,
			{ estimatedTokens: estTokens, availableTokens: available, contextWindow: modelMeta.contextWindow },
		);
	}
}

export function assertFitsContextWindow(
	utf8Bytes: number,
	modelMeta: CloudModelDescriptor | null,
	existingTokens = 0,
	imageCount = 0,
): void {
	assertFitsContextWindowTokens(estimatePromptTokens(utf8Bytes, imageCount), modelMeta, existingTokens);
}

export function estimateActiveContextBytes(messages: readonly Message[]): number {
	return utf8ByteLength(JSON.stringify(messages));
}

export function estimateActiveContextTokens(messages: readonly Message[]): number {
	if (messages.length === 0) return 0;
	let nonImageTextBytes = 0;
	let imageCount = 0;
	for (const msg of messages) {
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
		assertFitsContextWindowTokens(msg.estimatedTokens, modelMeta);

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
			assertFitsContextWindowTokens(estimateInboxItemsTokens(keptUserItems) + msg.estimatedTokens, modelMeta);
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
