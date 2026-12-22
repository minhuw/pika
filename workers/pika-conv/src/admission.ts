import type { Context } from "@earendil-works/chord/context";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import {
	type Conversation,
	defineDoc,
	InboxDoc,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	type SubmissionId,
	type UserInput,
} from "@earendil-works/pi-durable";
import { sha256Hex, utf8ByteLength } from "./auth.ts";
import { sanitizeWellFormed, validateRequestId } from "./limits.ts";
import {
	type CloudModelDescriptor,
	MAX_ADMISSION_FIFO,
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
	USER_ENVELOPE_HEADROOM_BYTES,
} from "./types.ts";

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

/** Conservative prompt token estimate per RFC-010 §4.2.2 (`Math.ceil(utf8Bytes / 3)`). */
export function estimatePromptTokens(utf8Bytes: number): number {
	return Math.ceil(Math.max(0, utf8Bytes) / 3);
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

export function assertFitsContextWindow(
	utf8Bytes: number,
	modelMeta: CloudModelDescriptor | null,
	existingTokens = 0,
): void {
	if (!modelMeta || !Number.isFinite(modelMeta.contextWindow) || modelMeta.contextWindow <= 0) {
		return;
	}
	const estTokens = estimatePromptTokens(utf8Bytes) + existingTokens;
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

export function estimateActiveContextBytes(messages: readonly Message[]): number {
	return utf8ByteLength(JSON.stringify(messages));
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
	const bodyHash = await sha256Hex(JSON.stringify({ mode: whenBusy, content }));

	return {
		requestId,
		content,
		whenBusy,
		bodyHash,
		canonicalWireBytes,
		rawContentBytes,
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
	if (msg.canonicalWireBytes > MAX_USER_WIRE_BYTES) {
		throw new AdmissionError(
			413,
			"message_too_large",
			`Canonical message wire size (${msg.canonicalWireBytes} B) exceeds ${MAX_USER_WIRE_BYTES} B limit`,
		);
	}
	assertFitsContextWindow(msg.rawContentBytes, modelMeta);

	return conversation.commit(async (tx) => {
		const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
		if (adm.sealed) {
			throw new AdmissionError(409, "conversation_sealed", "Conversation is sealed and read-only");
		}

		// 1. Check 64-entry FIFO cache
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

		// 2. FIFO miss: check durable submissions table BEFORE any table writes!
		const existingSub = await tx.submissionByRequest(ROOT_CONVERSATION_ID, msg.requestId);
		if (existingSub !== undefined) {
			throw new AdmissionError(
				409,
				"idempotency_key_conflict",
				"requestId was already used in an earlier submission",
			);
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
			assertFitsContextWindow(keptBytes + msg.rawContentBytes, modelMeta);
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

		// 3. Admit with explicit `onAbort: "keep"` strictly before any table writes
		const submissionId = await conversation.admit(tx, {
			type: "input",
			requestId: msg.requestId,
			content: msg.content,
			whenBusy: msg.whenBusy,
			onAbort: "keep",
		});

		// 4. Post-admit exact `InboxDoc.items` measurement in the SAME tx (rolls back `admit` on throw!)
		const updatedInbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
		const totalInboxBytes = utf8ByteLength(JSON.stringify(updatedInbox.items));
		const userItems = updatedInbox.items.filter((i) => i.mode !== "write");
		const userInboxBytes = utf8ByteLength(JSON.stringify(userItems));
		if (
			updatedInbox.items.length > MAX_INBOX_ITEMS ||
			userInboxBytes > MAX_USER_INBOX_BYTES ||
			totalInboxBytes > MAX_TOTAL_INBOX_BYTES
		) {
			throw new AdmissionError(429, "inbox_full", "Conversation inbox capacity exceeded", {
				itemCount: updatedInbox.items.length,
				userInboxBytes,
				totalInboxBytes,
			});
		}

		// 5. Record FIFO entry (<= 64), bump userTakeoverEpoch, clear pausedTaskId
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
