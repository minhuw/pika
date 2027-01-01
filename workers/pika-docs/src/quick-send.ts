/**
 * Exact-message `batch.quickSend` (`messageUid` + monotone `revision`), durable cloud `batch_deliveries`,
 * and authority-issued message metadata normalization for `DocumentDO`.
 *
 * Authority state (threads and batches) lives in the same `records` table as the shared `@pika/documents`
 * authority; these helpers operate on that SQLite storage transactionally so unrelated owner drafts stay
 * private and a repeated command is idempotent.
 */
import {
	type AgentRef,
	type CommentBatch,
	DOCUMENT_LIMITS as LIMITS,
	type DocumentSummary,
	DocumentError,
	type DocumentErrorCode,
	type JsonValue,
	type Thread,
	type ThreadMessage,
	announcementText,
	isCloudBatchTarget,
	sha256Hex,
} from "@pika/documents";
import { requireAgent, requireId } from "@pika/documents/authority";
import type { DocumentStorage } from "@pika/documents/storage";
import type { Attribution, ExpectedAgentWrites, MaxEffect } from "./outbound.ts";

export interface QuickSendItem {
	threadId: string;
	messageId: string;
	messageUid: string;
	revision: number;
}

export interface QuickSendTo extends AgentRef {
	/** Cloud Bot recipient; a conversation is addressed by `conversationId`. */
	botId?: string;
}

export interface QuickSendCommand {
	type: "batch.quickSend";
	batchId: string;
	to: QuickSendTo;
	items: QuickSendItem[];
	note?: string;
	attribution?: Attribution;
}

export interface StoredThreadMessage extends ThreadMessage {
	messageUid?: string;
	revision?: number;
	attribution?: Attribution;
}

export interface StoredThread extends Omit<Thread, "messages"> {
	messages: StoredThreadMessage[];
}

export interface StoredBatch extends CommentBatch {
	to: QuickSendTo;
	commandDigest?: string;
	items?: QuickSendItem[];
	attribution?: Attribution;
	frozenPayload?: string;
	localDevNotice?: string;
}

/**
 * Cloud delivery lifecycle. A bound `PIKA_EDGE` whose HMAC secret is not configured yet (routine
 * 0.11.0 upgrade before secret sync) stays `pending` and retryable; `local_dev_disabled` is only for
 * an unbound local-dev deployment with no `PIKA_EDGE` binding at all.
 */
export type BatchDeliveryStatus = "pending" | "announced" | "failed" | "local_dev_disabled";

/** Initial status for a cloud batch: pending whenever the `PIKA_EDGE` return binding exists. */
export function initialCloudDeliveryStatus(edgeBound: boolean): BatchDeliveryStatus {
	return edgeBound ? "pending" : "local_dev_disabled";
}

export interface BatchDeliveryRecord {
	batchId: string;
	docId: string;
	occurrenceId: string;
	to: QuickSendTo;
	createdAt: number;
	status: BatchDeliveryStatus;
	attempts: number;
	nextAttemptAt: number;
	/** Frozen request body committed atomically with the batch; retries never regenerate a mutable announcement. */
	frozenPayload?: string;
	/** Conversation chosen once for this delivery; every attempt goes to it, archived or not. */
	recipient?: string;
	/** Set on deliveries created by this build, so a failed choice is never mistaken for a 0.12.0 row. */
	recipientPending?: boolean;
	submissionId?: string;
	lastError?: string;
}

export interface MessageSnapshotEntry {
	text: string;
	editedAt?: number;
	messageUid?: string;
	revision?: number;
}

const encoder = new TextEncoder();
const messageKey = (threadId: string, messageId: string) => `${threadId}\0${messageId}`;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function errorWithCode(code: "batch_conflict" | "revision_conflict" | "mode_mismatch", message: string, details: Record<string, JsonValue> = {}): DocumentError {
	return new DocumentError(code as unknown as DocumentErrorCode, message, details);
}

/** Final transactional effect check for Bot document mutations (RFC-016 §5 / DOCUMENTS.md §4). */
export function assertBotMutationPolicy(
	actual: "direct" | "review",
	policy: { maxEffect?: MaxEffect; expectedAgentWrites?: ExpectedAgentWrites },
): void {
	if (policy.expectedAgentWrites && actual !== policy.expectedAgentWrites) {
		throw errorWithCode("mode_mismatch", `Agent writes mode changed (expected ${policy.expectedAgentWrites}, found ${actual})`, {
			expected: policy.expectedAgentWrites,
			actual,
		});
	}
	if (policy.maxEffect === "propose" && actual !== "review") {
		throw new DocumentError("forbidden", "Bot may only propose changes while the document is in direct mode");
	}
}

/** Deterministic legacy UID backfilled once for messages stored before `0.11.0`. */
export function legacyMessageUid(docId: string, threadId: string, messageId: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	const input = `${docId}\0${threadId}\0${messageId}`;
	for (let i = 0; i < input.length; i++) {
		const c = input.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
		h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
	}
	return `msgl_${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** Non-repeating creation identity for a new message; survives thread delete/recreate by never being reused. */
export function newMessageUid(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return `msgu_${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

function validMessageUid(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_.:-]{4,128}$/.test(value);
}

export function snapshotThreadMessages(storage: DocumentStorage): Map<string, MessageSnapshotEntry> {
	const snapshot = new Map<string, MessageSnapshotEntry>();
	for (const thread of storage.listRecords("thread") as unknown as StoredThread[]) {
		for (const message of thread.messages ?? []) {
			snapshot.set(messageKey(thread.id, message.id), {
				text: message.text,
				...(message.editedAt !== undefined && { editedAt: message.editedAt }),
				...(message.messageUid !== undefined && { messageUid: message.messageUid }),
				...(message.revision !== undefined && { revision: message.revision }),
			});
		}
	}
	return snapshot;
}

/**
 * Assigns authority-issued `messageUid` and monotone `revision` to stored messages. New messages get a
 * random UID and revision 1; pre-existing messages without metadata receive deterministic legacy UIDs
 * exactly once; edited messages bump their revision by one. Returns changed thread ids.
 */
export function normalizeThreadMessages(storage: DocumentStorage, docId: string, before?: Map<string, MessageSnapshotEntry>): string[] {
	const changed: string[] = [];
	storage.transaction(() => {
		for (const thread of storage.listRecords("thread") as unknown as StoredThread[]) {
			let threadChanged = false;
			const messages = (thread.messages ?? []).map((message) => {
				const key = messageKey(thread.id, message.id);
				const previous = before?.get(key);
				const isNew = before !== undefined && !before.has(key);
				const edited = previous !== undefined && (previous.text !== message.text || previous.editedAt !== message.editedAt);
				const messageUid = validMessageUid(message.messageUid)
					? message.messageUid
					: isNew
						? newMessageUid()
						: legacyMessageUid(docId, thread.id, message.id);
				let revision = Number.isSafeInteger(message.revision) && (message.revision as number) >= 1 ? (message.revision as number) : undefined;
				if (revision === undefined) {
					if (previous?.revision !== undefined) revision = edited ? previous.revision + 1 : previous.revision;
					else if (previous !== undefined) revision = edited ? 2 : 1;
					else revision = 1;
				} else if (edited && previous?.revision !== undefined && revision === previous.revision) {
					revision = previous.revision + 1;
				}
				if (messageUid === message.messageUid && revision === message.revision) return message;
				threadChanged = true;
				return { ...message, messageUid, revision };
			});
			if (!threadChanged) continue;
			storage.putRecord("thread", thread.id, { ...thread, messages } as unknown as JsonValue);
			changed.push(thread.id);
		}
	});
	return changed;
}

export function canonicalAgentRef(to: AgentRef & { botId?: string }): Record<string, string> {
	const { sessionId, name, nodeId, agentId, conversationId, botId } = to;
	return {
		sessionId,
		name,
		...(nodeId && { nodeId }),
		...(agentId && { agentId }),
		...(conversationId && { conversationId }),
		...(botId && { botId }),
	};
}

export function sortedQuickSendItems(items: readonly QuickSendItem[]): QuickSendItem[] {
	return [...items]
		.map((item) => ({ threadId: item.threadId, messageId: item.messageId, messageUid: item.messageUid, revision: item.revision }))
		.sort((a, b) =>
			a.threadId.localeCompare(b.threadId) ||
			a.messageId.localeCompare(b.messageId) ||
			a.messageUid.localeCompare(b.messageUid) ||
			a.revision - b.revision,
		);
}

/** `commandDigest` inside authority over `(docId, to, sorted(items), note)`. */
export async function quickSendCommandDigest(docId: string, input: Pick<QuickSendCommand, "to" | "items" | "note">): Promise<string> {
	const payload = JSON.stringify({
		docId,
		to: canonicalAgentRef(input.to),
		items: sortedQuickSendItems(input.items),
		note: input.note ?? null,
	});
	return sha256Hex(encoder.encode(payload));
}

function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Hashed 43-char occurrence key: `sha256_b64url(docId + "\0" + batchId).slice(0, 43)`. */
export async function batchOccurrenceId(docId: string, batchId: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`${docId}\0${batchId}`)));
	return base64url(digest).slice(0, 43);
}

export function validateQuickSendCommand(input: unknown): QuickSendCommand {
	if (!isRecord(input) || input.type !== "batch.quickSend") throw new DocumentError("invalid_request", "Expected a batch.quickSend command");
	const batchId = requireId(input.batchId);
	const rawTo = (isRecord(input.to) ? input.to : {}) as Record<string, unknown>;
	const normalizedTo: Record<string, unknown> = { ...rawTo };
	if (typeof normalizedTo.sessionId !== "string" || normalizedTo.sessionId === "") {
		if (typeof rawTo.conversationId === "string" && rawTo.conversationId !== "") normalizedTo.sessionId = rawTo.conversationId;
		else if (typeof rawTo.botId === "string" && rawTo.botId !== "") normalizedTo.sessionId = `bot:${rawTo.botId}`;
	}
	if (typeof normalizedTo.name !== "string" || normalizedTo.name === "") normalizedTo.name = "Cloud Bot";
	const to = requireAgent(normalizedTo as unknown as AgentRef) as QuickSendTo;
	if (typeof rawTo.botId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(rawTo.botId)) to.botId = rawTo.botId;
	const note = input.note;
	if (note !== undefined) {
		if (typeof note !== "string" || note.trim() === "") throw new DocumentError("invalid_request", "`note` must be a non-empty string");
		if (encoder.encode(note).byteLength > LIMITS.commentBytes) throw new DocumentError("too_large", `The note is larger than ${LIMITS.commentBytes} bytes`, { limit: LIMITS.commentBytes });
	}
	if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > LIMITS.threadsPerBatch) {
		throw new DocumentError("invalid_request", `A batch has 1 to ${LIMITS.threadsPerBatch} comments`);
	}
	const seen = new Set<string>();
	const items: QuickSendItem[] = input.items.map((raw) => {
		if (!isRecord(raw)) throw new DocumentError("invalid_request", "Malformed quick-send item");
		const threadId = requireId(raw.threadId);
		const messageId = requireId(raw.messageId);
		if (!validMessageUid(raw.messageUid)) throw new DocumentError("invalid_request", "Malformed `messageUid`");
		if (typeof raw.revision !== "number" || !Number.isSafeInteger(raw.revision) || raw.revision < 1) {
			throw new DocumentError("invalid_request", "`revision` must be a positive integer");
		}
		const key = `${threadId}\0${messageId}`;
		if (seen.has(key)) throw new DocumentError("invalid_request", "A batch names each comment once");
		seen.add(key);
		return { threadId, messageId, messageUid: raw.messageUid, revision: raw.revision };
	});
	return {
		type: "batch.quickSend",
		batchId,
		to,
		items,
		...(typeof note === "string" && { note }),
		...(isRecord(input.attribution) && { attribution: input.attribution as unknown as Attribution }),
	};
}

export interface QuickSendResult {
	batch: StoredBatch;
	existing: boolean;
	changedThreads: string[];
	delivery?: BatchDeliveryRecord;
}

function buildFrozenCloudPayload(docId: string, batch: StoredBatch, occurrenceId: string): string {
	if (!batch.frozenAnnouncement) throw new Error("frozen announcement missing before cloud payload freeze");
	return JSON.stringify({
		docId,
		batchId: batch.id,
		occurrenceId,
		to: batch.to,
		message: batch.frozenAnnouncement,
		...(batch.note && { note: batch.note }),
		...(batch.items && { items: batch.items }),
		...(batch.attribution && { attribution: batch.attribution }),
	});
}

export interface BatchSendInput {
	type: "batch.create" | "batch.send";
	batchId: string;
	threadIds: string[];
	to: AgentRef;
	note?: string;
}

function validateBatchSendCommand(input: BatchSendInput): { batchId: string; to: QuickSendTo; threadIds: string[]; note?: string } {
	if (!isRecord(input) || (input.type !== "batch.create" && input.type !== "batch.send")) throw new DocumentError("invalid_request", "Expected a batch.create or batch.send command");
	const batchId = requireId(input.batchId);
	const rawTo = (isRecord(input.to) ? input.to : {}) as Record<string, unknown>;
	const normalizedTo: Record<string, unknown> = { ...rawTo };
	if (typeof normalizedTo.sessionId !== "string" || normalizedTo.sessionId === "") {
		if (typeof rawTo.conversationId === "string" && rawTo.conversationId !== "") normalizedTo.sessionId = rawTo.conversationId;
		else if (typeof rawTo.botId === "string" && rawTo.botId !== "") normalizedTo.sessionId = `bot:${rawTo.botId}`;
	}
	if (typeof normalizedTo.name !== "string" || normalizedTo.name === "") normalizedTo.name = "Cloud Bot";
	const to = requireAgent(normalizedTo as unknown as AgentRef) as QuickSendTo;
	if (typeof rawTo.botId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(rawTo.botId)) to.botId = rawTo.botId;
	const note = input.note;
	if (note !== undefined) {
		if (typeof note !== "string" || note.trim() === "") throw new DocumentError("invalid_request", "`note` must be a non-empty string");
		if (encoder.encode(note).byteLength > LIMITS.commentBytes) throw new DocumentError("too_large", `The note is larger than ${LIMITS.commentBytes} bytes`, { limit: LIMITS.commentBytes });
	}
	if (!Array.isArray(input.threadIds) || input.threadIds.length === 0 || input.threadIds.length > LIMITS.threadsPerBatch) {
		throw new DocumentError("invalid_request", `A batch has 1 to ${LIMITS.threadsPerBatch} comments`);
	}
	const threadIds = [...new Set(input.threadIds.map((id) => requireId(id)))];
	return { batchId, to, threadIds, ...(typeof note === "string" && { note }) };
}

export interface BatchSendOptions {
	now: number;
	/** True when the `PIKA_EDGE` return binding exists, even if `PIKA_CLOUD_CONV_SECRET` is not synced yet. */
	edgeAvailable: boolean;
	summary: DocumentSummary;
	preArmDelivery?: (at: number) => Promise<void>;
}

/** Executes legacy `batch.create` / `batch.send` atomically, freezing the cloud payload with the batch. */
export async function executeBatchSend(
	storage: DocumentStorage,
	docId: string,
	input: BatchSendInput,
	options: BatchSendOptions,
): Promise<QuickSendResult> {
	const command = validateBatchSendCommand(input);
	const cloud = isCloudBatchTarget(command.to);
	const occurrenceId = cloud ? await batchOccurrenceId(docId, command.batchId) : undefined;
	if (cloud) await options.preArmDelivery?.(options.now);
	return storage.transaction(() => {
		const existing = storage.getRecord("batch", command.batchId) as unknown as StoredBatch | undefined;
		if (existing) return { batch: existing, existing: true, changedThreads: [] };
		normalizeThreadMessages(storage, docId);
		const threads = new Map((storage.listRecords("thread") as unknown as StoredThread[]).map((thread) => [thread.id, thread]));
		for (const threadId of command.threadIds) {
			if (!threads.has(threadId)) throw new DocumentError("not_found", "This comment does not exist any more");
		}
		const changedThreads: string[] = [];
		for (const threadId of command.threadIds) {
			const thread = threads.get(threadId)!;
			const messages = thread.messages.map((message) => (message.author.kind === "owner" && !message.batchId ? { ...message, batchId: command.batchId } : message));
			storage.putRecord("thread", threadId, { ...thread, sentAt: options.now, messages } as unknown as JsonValue);
			changedThreads.push(threadId);
		}
		const skeleton: StoredBatch = {
			id: command.batchId,
			to: command.to,
			...(command.note && { note: command.note }),
			threadIds: command.threadIds,
			createdAt: options.now,
			delivery: "stored",
		};
		const batch: StoredBatch = { ...skeleton, frozenAnnouncement: announcementText(options.summary, skeleton) };
		let delivery: BatchDeliveryRecord | undefined;
		if (cloud) {
			const frozenPayload = buildFrozenCloudPayload(docId, batch, occurrenceId!);
			batch.frozenPayload = frozenPayload;
			delivery = {
				batchId: command.batchId,
				docId,
				occurrenceId: occurrenceId!,
				to: command.to,
				createdAt: options.now,
				status: initialCloudDeliveryStatus(options.edgeAvailable),
				attempts: 0,
				nextAttemptAt: options.now,
				frozenPayload,
				recipientPending: true,
			};
			if (!options.edgeAvailable) {
				batch.localDevNotice = "PIKA_EDGE service binding is not configured; durable cloud quick-send is disabled in local development.";
			} // bound-but-unconfigured stays pending/retryable until PIKA_CLOUD_CONV_SECRET syncs
			storage.putRecord("batch_delivery", command.batchId, delivery as unknown as JsonValue);
		}
		storage.putRecord("batch", command.batchId, batch as unknown as JsonValue);
		return { batch, existing: false, changedThreads, ...(delivery && { delivery }) };
	});
}

/** Executes `batch.quickSend` atomically: duplicate batch check first, then exact-message draft validation. */
export async function executeQuickSend(
	storage: DocumentStorage,
	docId: string,
	input: QuickSendCommand,
	options: BatchSendOptions,
): Promise<QuickSendResult> {
	const command = validateQuickSendCommand(input);
	const digest = await quickSendCommandDigest(docId, command);
	const occurrenceId = await batchOccurrenceId(docId, command.batchId);
	const sortedItems = sortedQuickSendItems(command.items);
	const now = options.now;
	const cloud = isCloudBatchTarget(command.to);
	if (cloud) await options.preArmDelivery?.(now);

	return storage.transaction(() => {
		// Duplicate batch id is checked BEFORE consumed-draft validation so retries stay idempotent.
		const existing = storage.getRecord("batch", command.batchId) as unknown as StoredBatch | undefined;
		if (existing) {
			if (existing.commandDigest === digest) return { batch: existing, existing: true, changedThreads: [] };
			throw errorWithCode("batch_conflict", "This batch id was already used with different content", { reason: "batch_conflict", batchId: command.batchId });
		}
		normalizeThreadMessages(storage, docId);
		const threads = new Map((storage.listRecords("thread") as unknown as StoredThread[]).map((thread) => [thread.id, thread]));
		for (const item of sortedItems) {
			const thread = threads.get(item.threadId);
			const message = thread?.messages.find((candidate) => candidate.id === item.messageId);
			if (!thread || !message) {
				throw errorWithCode("revision_conflict", "A comment in this batch no longer exists", {
					reason: "revision_conflict",
					threadId: item.threadId,
					messageId: item.messageId,
				});
			}
			if (message.messageUid !== item.messageUid || message.revision !== item.revision) {
				throw errorWithCode("revision_conflict", "A comment changed since it was read", {
					reason: "revision_conflict",
					threadId: item.threadId,
					messageId: item.messageId,
					messageUid: message.messageUid ?? null,
					revision: message.revision ?? 1,
				});
			}
			if (message.author.kind !== "owner") throw new DocumentError("forbidden", "Only owner comments can be sent");
			if (message.batchId !== undefined) {
				throw errorWithCode("revision_conflict", "A comment in this batch was already sent", {
					reason: "revision_conflict",
					threadId: item.threadId,
					messageId: item.messageId,
				});
			}
		}
		const changedThreads: string[] = [];
		for (const threadId of new Set(sortedItems.map((item) => item.threadId))) {
			const thread = threads.get(threadId)!;
			const selected = new Set(sortedItems.filter((item) => item.threadId === threadId).map((item) => item.messageId));
			const messages = thread.messages.map((message) => (selected.has(message.id) ? { ...message, batchId: command.batchId } : message));
			const updated: StoredThread = { ...thread, sentAt: now, messages };
			storage.putRecord("thread", threadId, updated as unknown as JsonValue);
			changedThreads.push(threadId);
		}
		const skeleton: StoredBatch = {
			id: command.batchId,
			to: command.to,
			...(command.note && { note: command.note }),
			threadIds: [...new Set(sortedItems.map((item) => item.threadId))],
			createdAt: now,
			delivery: "stored",
			commandDigest: digest,
			items: sortedItems,
			...(command.attribution && { attribution: command.attribution }),
		};
		const batch: StoredBatch = { ...skeleton, frozenAnnouncement: announcementText(options.summary, skeleton) };
		let delivery: BatchDeliveryRecord | undefined;
		if (cloud) {
			const frozenPayload = buildFrozenCloudPayload(docId, batch, occurrenceId);
			batch.frozenPayload = frozenPayload;
			delivery = {
				batchId: command.batchId,
				docId,
				occurrenceId,
				to: command.to,
				createdAt: now,
				status: initialCloudDeliveryStatus(options.edgeAvailable),
				attempts: 0,
				nextAttemptAt: now,
				frozenPayload,
				recipientPending: true,
			};
			if (!options.edgeAvailable) {
				batch.localDevNotice = "PIKA_EDGE service binding is not configured; durable cloud quick-send is disabled in local development.";
			} // bound-but-unconfigured stays pending/retryable until PIKA_CLOUD_CONV_SECRET syncs
			storage.putRecord("batch_delivery", command.batchId, delivery as unknown as JsonValue);
		}
		storage.putRecord("batch", command.batchId, batch as unknown as JsonValue);
		return { batch, existing: false, changedThreads, ...(delivery && { delivery }) };
	});
}

/** Adds the chosen recipient to a frozen admission payload without changing the stored freeze. */
export function addressFrozenCloudPayload(frozenPayload: string, recipient: string): string {
	const parsed = JSON.parse(frozenPayload) as Record<string, unknown>;
	const to = isRecord(parsed.to) ? { ...parsed.to } : {};
	to.conversationId = recipient;
	parsed.to = to;
	return JSON.stringify(parsed);
}

/** The explicitly addressed conversation of a frozen payload, if any. */
export function frozenCloudConversationId(frozenPayload: string): string | undefined {
	try {
		const parsed = JSON.parse(frozenPayload) as { to?: unknown };
		if (!isRecord(parsed.to)) return undefined;
		const conversationId = parsed.to.conversationId;
		return typeof conversationId === "string" && conversationId.trim() !== "" ? conversationId.trim() : undefined;
	} catch {
		return undefined;
	}
}

/** Legacy tried delivery: ask the recipient route to only reuse an existing conversation older than the batch. */
export function legacyRecipientLookupPayload(frozenPayload: string, beforeMs: number): string {
	const parsed = JSON.parse(frozenPayload) as Record<string, unknown>;
	parsed.existingBeforeMs = beforeMs;
	return JSON.stringify(parsed);
}

export function listPendingBatchDeliveries(storage: DocumentStorage, now: number): BatchDeliveryRecord[] {
	return (storage.listRecords("batch_delivery") as unknown as BatchDeliveryRecord[])
		.filter((delivery) => delivery.status === "pending" && delivery.nextAttemptAt <= now)
		.sort((a, b) => a.createdAt - b.createdAt || a.batchId.localeCompare(b.batchId));
}

/** An announced one is never sent again. Its row stays, because it is what a repeated command is compared with. */
function withoutPayload<T extends { frozenPayload?: string }>({ frozenPayload: _frozenPayload, ...rest }: T): Omit<T, "frozenPayload"> {
	return rest;
}

export function markBatchDeliveryAttempt(storage: DocumentStorage, batchId: string, update: Partial<BatchDeliveryRecord>): BatchDeliveryRecord | undefined {
	const existing = storage.getRecord("batch_delivery", batchId) as unknown as BatchDeliveryRecord | undefined;
	if (!existing) return undefined;
	const merged: BatchDeliveryRecord = { ...existing, ...update };
	const next: BatchDeliveryRecord = merged.status === "announced" ? withoutPayload(merged) : merged;
	storage.putRecord("batch_delivery", batchId, next as unknown as JsonValue);
	return next;
}

export function markBatchAnnounced(storage: DocumentStorage, batchId: string, announcedAt: number): StoredBatch | undefined {
	const batch = storage.getRecord("batch", batchId) as unknown as StoredBatch | undefined;
	if (!batch) return undefined;
	const announced: StoredBatch = batch.delivery === "announced" ? batch : { ...batch, delivery: "announced", announcedAt };
	const next: StoredBatch = withoutPayload(announced);
	storage.putRecord("batch", batchId, next as unknown as JsonValue);
	return next;
}
