/** One document: its content, comments, history, and live connections. */
import { DurableObject } from "cloudflare:workers";
import type { ScriptAnswer, ScriptCall } from "@pika/docs-script/contract";
import { scriptHelp } from "@pika/docs-script/reference";
import {
	type AgentChange,
	type AgentOp,
	type AgentRef,
	acceptsAsset,
	type AssetRef,
	type Author,
	CLOSE_DELETED,
	type CsvCommit,
	type DocumentCommand,
	DocumentError,
	type DocumentOutputReport,
	type DocumentSummary,
	type DocumentVersion,
	type FallenText,
	isBetterKnown,
	type JsonValue,
	DOCUMENT_LIMITS as LIMITS,
	type ProposalEntry,
	type ReadRequest,
	type ReadResult,
	sha256Hex,
	toWireError,
} from "@pika/documents";
import type { AgentCommentsView, AgentOutputView } from "@pika/documents/authority";
import type { HubConnection } from "@pika/documents/hub";
import type { CsvExport, ImportResult } from "@pika/documents/table";
import {
	type AssetSweepResult,
	collectReferencedAssetIds,
	type DocumentStorageSummary,
	listDocumentAssetsInR2,
	type R2AssetObject,
	UNREFERENCED_ASSET_GRACE_MS,
} from "./asset-gc.ts";
import { EarliestAlarm } from "./earliest-alarm.ts";
import type { Env } from "./env.ts";
import type { CsvHost, DocumentHost, HostContext } from "./host.ts";
import type { LibraryAnswer } from "./library-do.ts";
import { assetPrefix, libraryName } from "./names.ts";
import { buildDocsToEdgeHeaders, buildEdgeInternalUrl, hasAttribution, type Attribution, type DocsActor, type ExpectedAgentWrites, type MaxEffect } from "./outbound.ts";
import { type References, referencesOf } from "./references.ts";
import {
	addressFrozenCloudPayload,
	assertBotMutationPolicy,
	type BatchSendInput,
	executeBatchSend,
	executeQuickSend,
	frozenCloudConversationId,
	legacyRecipientLookupPayload,
	listPendingBatchDeliveries,
	markBatchAnnounced,
	markBatchDeliveryAttempt,
	normalizeThreadMessages,
	type QuickSendCommand,
	type StoredBatch,
	type StoredThread,
	type StoredThreadMessage,
	snapshotThreadMessages,
} from "./quick-send.ts";
import { type Result, toResult, unwrap } from "./result.ts";
import type { ServedTypes } from "./served.ts";
import { createSqlStorage, createTables, hasTables } from "./sql-storage.ts";
import { EXPORT_IDLE_MS } from "./table-exports.ts";
import { calendarZone } from "./zone.ts";

/** After this time pika-edge checks a connection again, in case the message about a revoked client got lost. */
const MAX_SOCKET_AGE_MS = 15 * 60_000;
const CLOSE_CHECK_AGAIN = 4408;
const LIBRARY_DELAY_MS = 1_000;
const LIBRARY_RETRY_MS = 60_000;
/** After a failed sweep of the files, doubled each time: most causes stay until somebody edits the document. */
const ASSET_GC_RETRY_MS = 60_000;
const ASSET_GC_MAX_RETRY_MS = 24 * 60 * 60_000;

interface Attachment {
	openedAt: number;
	clientId?: number;
	/** Of the hub, see `HubConnection.kept`. */
	kept?: JsonValue;
}
interface Identity {
	uid: string;
	id: string;
	type: string;
}
interface StoredAssetRecord extends AssetRef {
	uploadedAt?: number;
}

export interface BotMutationPolicy {
	expectedAgentWrites?: ExpectedAgentWrites;
	maxEffect?: MaxEffect;
}

const BATCH_DELIVERY_MAX_BACKOFF_MS = 5 * 60_000;
const BATCH_DELIVERY_BASE_BACKOFF_MS = 5_000;

export abstract class DocumentObject extends DurableObject<Env> {
	protected abstract readonly served: ServedTypes;
	#host: DocumentHost | undefined;
	readonly #context: HostContext;
	readonly #connections = new WeakMap<WebSocket, HubConnection>();
	readonly #alarm = new EarliestAlarm(this.ctx.storage, () => hasTables(this.ctx.storage.sql) && !this.#isTrashed());
	#libraryTimer: ReturnType<typeof setTimeout> | null = null;
	/** Counts the changes the library should hear of, to tell whether one came while it was told. */
	#libraryChanges = 0;
	#libraryPush: Promise<void> | undefined;
	/** Counts how often the library got the links in another way than by a push, or asked for them: an answer from before says nothing then. */
	#referencesAsked = 0;
	#delivering = false;
	#assetWriteEpoch = 0;
	readonly #activeUploads = new Map<string, number>();
	readonly #deletingAssets = new Map<string, Promise<void>>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.#context = {
			storage: ctx.storage,
			connections: () => ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN).map((ws) => this.#connection(ws)),
			now: () => Date.now(),
			changed: () => this.#libraryIsBehind(),
		};
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
	}

	#identity(): Identity {
		const identity = hasTables(this.ctx.storage.sql) && createSqlStorage(this.ctx.storage).getRecord("host", "identity");
		if (!identity) throw new DocumentError("not_found", "The document does not exist");
		return identity as unknown as Identity;
	}
	#isTrashed(): boolean {
		return hasTables(this.ctx.storage.sql) && Boolean(createSqlStorage(this.ctx.storage).getRecord("host", "trashed"));
	}
	/**
	 * Open Review proposals as `ProposalStore.load` rebuilds them, for asset GC:
	 * proposals are applied onto a clone of the live document and scanned in
	 * their applied state, never by regex over the stored patch bytes (a
	 * `replace_text` suffix alone cannot form the full asset id).
	 */
	#openProposalsForGc(): { module: ReturnType<ServedTypes["module"]>; entries: ProposalEntry[] } | undefined {
		if (!hasTables(this.ctx.storage.sql)) return undefined;
		const storage = this.#storage();
		const records = storage.listRecords("proposal-open") as unknown as Array<{ id: string }>;
		if (records.length === 0) return undefined;
		const entries: ProposalEntry[] = records.map((record) => {
			const patch = storage.getBlob("proposal:" + record.id);
			const base = storage.getBlob("proposal-base:" + record.id);
			if (!patch || !base) throw new Error(`Asset GC aborted: open proposal ${record.id} is missing its patch`);
			return { edit: record as unknown as ProposalEntry["edit"], patch: { base, update: patch } };
		});
		return { module: this.served.module(this.#identity().type), entries };
	}
	#requireActive(): Identity {
		const identity = this.#identity();
		if (this.#isTrashed()) throw new DocumentError("deleted", "This document is in Trash");
		return identity;
	}
	#open(): DocumentHost {
		this.#host ??= this.served.get(this.#requireActive().type).open(this.#context);
		return this.#host;
	}

	#storage() {
		return createSqlStorage(this.ctx.storage);
	}
	#publish(event: unknown): void {
		const hub = this.#open().hub as unknown as { publish?: (event: unknown) => void };
		hub.publish?.(event);
	}
	#publishThread(threadId: string): void {
		const host = this.#open();
		const thread = host.authority.threads().find((candidate) => candidate.id === threadId);
		if (!thread) return;
		this.#publish({ type: "thread", id: threadId, thread });
		this.#publish({ type: "summary", summary: host.authority.summary() });
	}
	#messageSnapshot() {
		return hasTables(this.ctx.storage.sql) ? snapshotThreadMessages(this.#storage()) : undefined;
	}
	#normalizeAfter(before: ReturnType<typeof snapshotThreadMessages> | undefined): void {
		if (!before || !hasTables(this.ctx.storage.sql)) return;
		const { id: docId } = this.#identity();
		for (const threadId of normalizeThreadMessages(this.#storage(), docId, before)) this.#publishThread(threadId);
	}
	#ensureMessageMetadata(): void {
		if (!hasTables(this.ctx.storage.sql)) return;
		const { id: docId } = this.#identity();
		for (const threadId of normalizeThreadMessages(this.#storage(), docId)) this.#publishThread(threadId);
	}
	/** The return binding exists (secret may still be pending sync after a routine upgrade). */
	#edgeBound(): boolean {
		return Boolean(this.env.PIKA_EDGE);
	}
	#openProposalSnapshot(): Map<
		string,
		{ id: string; revision: number; summary?: string; convId?: string; nodeId?: string }
	> {
		const map = new Map<string, { id: string; revision: number; summary?: string; convId?: string; nodeId?: string }>();
		if (!hasTables(this.ctx.storage.sql)) return map;
		const records = this.#storage().listRecords("proposal-open") as unknown as Array<{
			id?: string;
			revision?: number;
			summary?: string;
			author?: { agent?: { conversationId?: string; nodeId?: string } };
		}>;
		for (const record of records) {
			if (!record || typeof record.id !== "string" || typeof record.revision !== "number") continue;
			map.set(record.id, {
				id: record.id,
				revision: record.revision,
				...(typeof record.summary === "string" && record.summary.trim() ? { summary: record.summary.trim() } : {}),
				...(typeof record.author?.agent?.conversationId === "string" && record.author.agent.conversationId.trim()
					? { convId: record.author.agent.conversationId.trim() }
					: {}),
				...(typeof record.author?.agent?.nodeId === "string" && record.author.agent.nodeId.trim()
					? { nodeId: record.author.agent.nodeId.trim() }
					: {}),
			});
		}
		return map;
	}
	#projectSettledProposals(
		commandType: "proposal.accept" | "proposal.reject",
		beforeOpen: Map<string, { id: string; revision: number; summary?: string; convId?: string; nodeId?: string }>,
	): void {
		if (beforeOpen.size === 0 || !hasTables(this.ctx.storage.sql)) return;
		const storage = this.#storage();
		const afterOpenIds = new Set(
			(storage.listRecords("proposal-open") as unknown as Array<{ id?: string }>)
				.map((r) => r?.id)
				.filter((id): id is string => typeof id === "string"),
		);
		const summary = this.#open().authority.summary();
		const docLabel = summary.title?.trim() || this.#identity().id;
		const state = commandType === "proposal.accept" ? ("resolved" as const) : ("dismissed" as const);
		const settled: Array<{
			proposalId: string;
			projRev: number;
			state: "resolved" | "dismissed";
			title: string;
			body?: string;
			convId?: string;
			nodeId?: string;
		}> = [];
		for (const [proposalId, prev] of beforeOpen) {
			if (afterOpenIds.has(proposalId)) continue;
			let projRev = prev.revision + 1;
			if (commandType === "proposal.reject") {
				const rejected = storage.getRecord("proposal-rejected", proposalId) as unknown as { revision?: number } | undefined;
				if (typeof rejected?.revision === "number" && Number.isSafeInteger(rejected.revision) && rejected.revision >= projRev) {
					projRev = rejected.revision;
				}
			}
			settled.push({
				proposalId,
				projRev,
				state,
				title: `Proposed edit to ${docLabel}`,
				...(prev.summary ? { body: prev.summary } : {}),
				...(prev.convId ? { convId: prev.convId } : {}),
				...(prev.nodeId ? { nodeId: prev.nodeId } : {}),
			});
		}
		if (settled.length > 0) this.#projectDocProposals(settled);
	}
	#projectDocProposals(
		items: ReadonlyArray<{
			proposalId: string;
			projRev: number;
			state: "open" | "resolved" | "dismissed";
			title: string;
			body?: string;
			convId?: string;
			botId?: string;
			nodeId?: string;
			actor?: DocsActor;
			attribution?: Attribution;
		}>,
	): void {
		const edge = this.env.PIKA_EDGE;
		const secret = this.env.PIKA_CLOUD_CONV_SECRET?.trim();
		if (!edge || !secret || items.length === 0 || !hasTables(this.ctx.storage.sql)) return;
		let uid: string;
		let docId: string;
		let docTitle = "";
		try {
			const ident = this.#identity();
			uid = ident.uid;
			docId = ident.id;
			docTitle = this.#open().authority.summary().title?.trim() ?? "";
		} catch {
			return;
		}
		const relPath = "/__internal/attention-projection";
		const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, uid, relPath);
		const baseItems = items.map((item) => ({ ...item }));
		this.ctx.waitUntil(
			(async () => {
				for (const item of baseItems) {
					try {
						const payload: Record<string, unknown> = {
							itemId: `doc_prop:${docId}:${item.proposalId}`,
							kind: "doc_proposal",
							docId,
							...(item.convId ? { convId: item.convId } : {}),
							...(item.botId ? { botId: item.botId } : {}),
							...(item.nodeId ? { nodeId: item.nodeId } : {}),
							source: "docs",
							state: item.state,
							title: item.title.slice(0, 256),
							...(item.body ? { body: item.body.slice(0, 4_096) } : {}),
							metadata: {
								docId,
								proposalId: item.proposalId,
								...(docTitle ? { docTitle } : {}),
							},
							projRev: Math.max(1, Math.trunc(item.projRev)),
						};
						const body = JSON.stringify(payload);
						const headers = await buildDocsToEdgeHeaders({
							secret,
							uid,
							method: "POST",
							relPath,
							body,
							...(item.actor && { actor: item.actor }),
							...(item.attribution && { attribution: item.attribution }),
						});
						const response = await edge.fetch(url, { method: "POST", headers, body });
						await response.body?.cancel().catch(() => {});
					} catch {
						// Best-effort projection: never block or fail document edits on Edge unavailability.
					}
				}
			})(),
		);
	}
	/** Pre-arm BEFORE the commit: if the object dies after commit, recovery is already scheduled. */
	#preArmDeliveryAlarm(at: number): Promise<void> {
		return this.#wakeAt(at);
	}
	#scheduleDeliveryWake(): void {
		if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) return;
		const pending = (this.#storage().listRecords("batch_delivery") as unknown as { status: string; nextAttemptAt: number }[]).filter(
			(delivery) => delivery.status === "pending",
		);
		if (pending.length === 0) return;
		const next = Math.min(...pending.map((delivery) => delivery.nextAttemptAt));
		if (Number.isFinite(next)) this.ctx.waitUntil(this.#wakeAt(next));
	}
	async #deliverPendingBatches(): Promise<void> {
		if (this.#delivering || !hasTables(this.ctx.storage.sql) || this.#isTrashed()) return;
		const edge = this.env.PIKA_EDGE;
		const secret = this.env.PIKA_CLOUD_CONV_SECRET?.trim();
		const storage = this.#storage();
		if (!edge) {
			// Local dev without the return binding at all: disable cleanly instead of retrying forever.
			const disabled = listPendingBatchDeliveries(storage, Date.now());
			if (disabled.length === 0) return;
			for (const delivery of disabled) {
				storage.transaction(() => {
					markBatchDeliveryAttempt(storage, delivery.batchId, { status: "local_dev_disabled", lastError: "PIKA_EDGE service binding is not configured" });
				});
			}
			return;
		}
		if (!secret) {
			// Bound but HMAC secret not synced yet (routine 0.11.0 upgrade): keep deliveries pending
			// and retryable with backoff; never permanently disable or drop them.
			const waiting = listPendingBatchDeliveries(storage, Date.now());
			if (waiting.length === 0) {
				this.#scheduleDeliveryWake();
				return;
			}
			for (const delivery of waiting) {
				const attempts = delivery.attempts + 1;
				const backoff = Math.min(BATCH_DELIVERY_MAX_BACKOFF_MS, BATCH_DELIVERY_BASE_BACKOFF_MS * 2 ** Math.min(attempts - 1, 8));
				storage.transaction(() => {
					markBatchDeliveryAttempt(storage, delivery.batchId, {
						status: "pending",
						attempts,
						nextAttemptAt: Date.now() + backoff,
						lastError: "PIKA_CLOUD_CONV_SECRET is not configured yet; delivery will retry after secret sync",
					});
				});
			}
			this.#scheduleDeliveryWake();
			return;
		}
		const now = Date.now();
		const deliveries = listPendingBatchDeliveries(storage, now);
		if (deliveries.length === 0) {
			this.#scheduleDeliveryWake();
			return;
		}
		this.#delivering = true;
		try {
			const { uid } = this.#requireActive();
			for (const delivery of deliveries) {
				if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) return;
				const current = this.#storage();
				const batch = current.getRecord("batch", delivery.batchId) as unknown as StoredBatch | undefined;
				if (!batch) {
					const attempts = delivery.attempts + 1;
					const backoff = Math.min(BATCH_DELIVERY_MAX_BACKOFF_MS, BATCH_DELIVERY_BASE_BACKOFF_MS * 2 ** Math.min(attempts - 1, 8));
					current.transaction(() => {
						markBatchDeliveryAttempt(current, delivery.batchId, { status: "pending", attempts, nextAttemptAt: Date.now() + backoff, lastError: "batch record missing" });
					});
					continue;
				}
				if (batch.delivery === "announced") {
					// Never delete delivery records or pending work; reconcile the delivery row only.
					if (delivery.status !== "announced") {
						current.transaction(() => {
							markBatchDeliveryAttempt(current, delivery.batchId, { status: "announced", submissionId: delivery.submissionId, attempts: delivery.attempts });
						});
					}
					continue;
				}
				const frozenPayload = delivery.frozenPayload ?? batch.frozenPayload;
				if (!frozenPayload) {
					const attempts = delivery.attempts + 1;
					const backoff = Math.min(BATCH_DELIVERY_MAX_BACKOFF_MS, BATCH_DELIVERY_BASE_BACKOFF_MS * 2 ** Math.min(attempts - 1, 8));
					current.transaction(() => {
						markBatchDeliveryAttempt(current, delivery.batchId, { status: "pending", attempts, nextAttemptAt: Date.now() + backoff, lastError: "frozen payload missing" });
					});
					continue;
				}
				const attempts = delivery.attempts + 1;
				const backoff = Math.min(BATCH_DELIVERY_MAX_BACKOFF_MS, BATCH_DELIVERY_BASE_BACKOFF_MS * 2 ** Math.min(attempts - 1, 8));
				let lastError = "";
				let admitted = false;
				let failed = false;
				let recipient = delivery.recipient;
				try {
					if (!recipient) {
						const legacyTried =
							delivery.recipientPending !== true && delivery.attempts > 0 && !frozenCloudConversationId(frozenPayload);
						const chooseBody = legacyTried ? legacyRecipientLookupPayload(frozenPayload, delivery.createdAt) : frozenPayload;
						const chosen = await this.#postDocBatchRoute(edge, secret, uid, "/__internal/doc-batch-recipient", chooseBody, batch.attribution);
						const chosenCode = typeof chosen.parsed?.error === "string" ? chosen.parsed.error : "";
						const chosenId = typeof chosen.parsed?.conversationId === "string" ? chosen.parsed.conversationId.trim() : "";
						if (chosen.ok && chosenId) {
							recipient = chosenId;
							current.transaction(() => {
								markBatchDeliveryAttempt(current, delivery.batchId, { recipient: chosenId });
							});
						} else if (chosen.status === 404 && chosenCode === "not_found") {
							// Older Edge without the recipient route: wait for the upgrade; never send the old way.
							lastError = "recipient route unavailable on Edge (waiting for upgrade)";
						} else if (this.#terminalDeliveryError(chosen.status, chosenCode)) {
							failed = true;
							lastError = `HTTP ${chosen.status}${chosenCode ? ` ${chosenCode}` : ""}${typeof chosen.parsed?.message === "string" ? `: ${chosen.parsed.message}` : ""}`;
						} else {
							lastError = `HTTP ${chosen.status}${chosenCode ? ` ${chosenCode}` : ""}`;
						}
					}
					if (recipient && !failed) {
						const admitBody = addressFrozenCloudPayload(frozenPayload, recipient);
						const result = await this.#postDocBatchRoute(edge, secret, uid, "/__internal/doc-batch-admit", admitBody, batch.attribution);
						const parsed = result.parsed;
						const code = typeof parsed?.error === "string" ? parsed.error : "";
						if (result.ok && parsed?.admitted === true && (typeof parsed.submissionId === "string" || typeof parsed.submissionId === "number")) {
							admitted = true;
							const announcedAt = Date.now();
							current.transaction(() => {
								const updated = markBatchAnnounced(current, delivery.batchId, announcedAt);
								markBatchDeliveryAttempt(current, delivery.batchId, {
									status: "announced",
									submissionId: String(parsed?.submissionId),
									attempts,
								});
								if (updated) this.#publish({ type: "batch", batch: updated });
							});
						} else if (result.status === 409 && code === "digest_mismatch") {
							// The conversation already recorded this occurrence under a changed envelope
							// (Bot epoch moved): a receipt exists, so the batch was received.
							admitted = true;
							const announcedAt = Date.now();
							current.transaction(() => {
								const updated = markBatchAnnounced(current, delivery.batchId, announcedAt);
								markBatchDeliveryAttempt(current, delivery.batchId, { status: "announced", attempts });
								if (updated) this.#publish({ type: "batch", batch: updated });
							});
						} else if (parsed?.discardedStaleEpoch === true) {
							// A 200 with discardedStaleEpoch is not delivered; end visibly.
							failed = true;
							lastError = `HTTP ${result.status} stale_bot_epoch: the Bot's epoch moved before this batch was admitted`;
						} else if (this.#terminalDeliveryError(result.status, code)) {
							failed = true;
							lastError = `HTTP ${result.status}${code ? ` ${code}` : ""}${typeof parsed?.message === "string" ? `: ${parsed.message}` : ""}`;
						} else {
							lastError = `HTTP ${result.status}${code ? ` ${code}` : ""}`;
						}
					}
				} catch (error) {
					lastError = error instanceof Error ? error.message : String(error);
				}
				if (failed) {
					current.transaction(() => {
						markBatchDeliveryAttempt(current, delivery.batchId, { status: "failed", attempts, lastError });
					});
					this.#projectBatchDeliveryFailure(batch, lastError);
				} else if (!admitted) {
					current.transaction(() => {
						markBatchDeliveryAttempt(current, delivery.batchId, {
							status: "pending",
							attempts,
							nextAttemptAt: Date.now() + backoff,
							lastError,
						});
					});
				}
			}
		} finally {
			this.#delivering = false;
			this.#scheduleDeliveryWake();
		}
	}

	async #postDocBatchRoute(
		edge: Fetcher,
		secret: string,
		uid: string,
		relPath: "/__internal/doc-batch-recipient" | "/__internal/doc-batch-admit",
		body: string,
		attribution: Attribution | undefined,
	): Promise<{ ok: boolean; status: number; parsed?: Record<string, unknown> }> {
		const headers = await buildDocsToEdgeHeaders({
			secret,
			uid,
			method: "POST",
			relPath,
			body,
			...(attribution && { attribution }),
		});
		const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, uid, relPath);
		const response = await edge.fetch(url, { method: "POST", headers, body });
		const text = await response.text().catch(() => "");
		let parsed: Record<string, unknown> | undefined;
		try {
			const value = JSON.parse(text) as unknown;
			if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
		} catch {
			parsed = undefined;
		}
		return { ok: response.ok, status: response.status, parsed };
	}

	#terminalDeliveryError(status: number, code: string): boolean {
		if (
			code === "conversation_deleted" ||
			code === "conversation_released" ||
			code === "conversation_sealed" ||
			code === "conversation_not_found" ||
			code === "conversation_deleting" ||
			code === "doc_batch_recipient_not_found" ||
			code === "doc_batch_recipient_ambiguous" ||
			code === "bot_not_found" ||
			code === "immutable_context_mismatch" ||
			code === "stale_bot_epoch"
		) {
			return true;
		}
		return code === "not_found" && status === 404;
	}

	/** Best-effort one-shot Needs-you notice so the owner sees a failed delivery without endless retries. */
	#projectBatchDeliveryFailure(batch: StoredBatch, reason: string): void {
		const edge = this.env.PIKA_EDGE;
		const secret = this.env.PIKA_CLOUD_CONV_SECRET?.trim();
		if (!edge || !secret) return;
		let uid: string;
		let docId: string;
		let docTitle = "";
		try {
			const ident = this.#identity();
			uid = ident.uid;
			docId = ident.id;
			docTitle = this.#open().authority.summary().title?.trim() ?? "";
		} catch {
			return;
		}
		const relPath = "/__internal/attention-projection";
		const url = buildEdgeInternalUrl(this.env.PIKA_BASE_PATH, uid, relPath);
		const botId = batch.to.botId ?? (batch.to.sessionId?.startsWith("bot:") ? batch.to.sessionId.slice(4) : undefined);
		const payload: Record<string, unknown> = {
			itemId: `doc_batch_failed:${docId}:${batch.id}`,
			kind: "doc_mention",
			docId,
			...(botId && { botId }),
			source: "docs",
			state: "open",
			title: `Comments not delivered to ${batch.to.name}`.slice(0, 256),
			body: reason.slice(0, 4_096),
			metadata: { docId, batchId: batch.id, ...(docTitle ? { docTitle } : {}) },
			projRev: 1,
		};
		const body = JSON.stringify(payload);
		this.ctx.waitUntil(
			(async () => {
				try {
					const headers = await buildDocsToEdgeHeaders({ secret, uid, method: "POST", relPath, body });
					const response = await edge.fetch(url, { method: "POST", headers, body });
					await response.body?.cancel().catch(() => {});
				} catch {
					// Best-effort projection: the batch stays failed even if Needs-you is unavailable.
				}
			})(),
		);
	}

	// ------------------------------------------------------------------ life

	/** Repeating it with the same id changes nothing and returns the document. */
	init(input: Identity & { title: string; source?: string; author?: Author }): Promise<Result<DocumentSummary> & { references?: References }> {
		return this.#withReferences(() => {
			const { sql } = this.ctx.storage;
			if (hasTables(sql)) {
				this.#requireActive();
				return this.#open().authority.summary();
			}
			const { uid, id, type, title, source, author } = input;
			const kind = this.served.forNew(type, source);
			this.ctx.storage.transactionSync(() => {
				createTables(sql);
				createSqlStorage(this.ctx.storage).putRecord("host", "identity", { uid, id, type });
				kind.create(this.#context, { id, title, ...(source !== undefined && { source }), ...(author && { author }) });
			});
			return this.#open().authority.summary();
		});
	}

	/** Marks the document as trashed, closing all open windows and background host activity while preserving content and R2 assets. */
	markTrashed(trashedAt: number): Promise<Result<null>> {
		return toResult(() => {
			this.#identity();
			for (const ws of this.ctx.getWebSockets()) ws.close(CLOSE_DELETED, "The document was moved to Trash");
			if (this.#libraryTimer !== null) clearTimeout(this.#libraryTimer);
			this.#libraryTimer = null;
			this.#host?.close();
			this.#host = undefined;
			const storage = this.#storage();
			storage.putRecord("host", "trashed", { trashedAt });
			storage.deleteRecord("host", "library-behind");
			return null;
		});
	}

	/** Restores a trashed document back to active state and returns its current summary. Trashing dropped what the library had not heard yet. */
	markRestored(): Promise<Result<DocumentSummary> & { references?: References }> {
		return this.#withReferences(async () => {
			this.#identity();
			this.#storage().deleteRecord("host", "trashed");
			const summary = this.#open().authority.summary();
			this.#scheduleDeliveryWake();
			this.#ensureAssetGcScheduled();
			// An alarm that came while the document was in Trash did nothing, and set no other.
			const sweepAt = this.#storage().getRecord("host", "asset-gc-at");
			if (typeof sweepAt === "number") await this.#wakeAt(sweepAt);
			return summary;
		});
	}

	/** Deletes everything: files, content, comments, history. Safe to repeat. */
	async purge(uid: string, id: string): Promise<void> {
		for (const ws of this.ctx.getWebSockets()) ws.close(CLOSE_DELETED, "The document was deleted");
		if (this.#libraryTimer !== null) clearTimeout(this.#libraryTimer);
		this.#libraryTimer = null;
		this.#host?.close();
		this.#host = undefined;
		await this.ctx.storage.deleteAlarm();
		// Content first: from here on nothing can be read or added, also if deleting the files has to be repeated.
		await this.ctx.storage.deleteAll();
		await this.#deleteFiles(await assetPrefix(uid, id));
	}
	async #deleteFiles(prefix: string): Promise<void> {
		for (;;) {
			const { objects } = await this.env.DOCUMENT_ASSETS.list({ prefix, limit: 1_000 });
			if (objects.length === 0) return;
			await this.env.DOCUMENT_ASSETS.delete(objects.map((object) => object.key));
		}
	}

	#ensureAssetGcScheduled(): void {
		if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) return;
		if (this.#assetsRaw().length === 0) return;
		const storage = this.#storage();
		const existing = storage.getRecord("host", "asset-gc-at");
		if (typeof existing === "number" && Number.isFinite(existing)) return;
		const at = Date.now() + UNREFERENCED_ASSET_GRACE_MS + 1;
		storage.putRecord("host", "asset-gc-at", at);
		this.ctx.waitUntil(this.#wakeAt(at));
	}
	async #scheduleAssetGc(at: number): Promise<void> {
		if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) return;
		const storage = this.#storage();
		const existing = storage.getRecord("host", "asset-gc-at");
		const target = typeof existing === "number" && Number.isFinite(existing) ? Math.min(existing, at) : at;
		if (existing !== target) storage.putRecord("host", "asset-gc-at", target);
		await this.#wakeAt(target);
	}

	/** Of the live text only: proposals, comments, and drafts are not part of it. Undefined for types without links of their own. */
	#references(): References | undefined {
		const markdown = this.#open().liveMarkdown?.();
		return markdown === undefined ? undefined : referencesOf(markdown);
	}
	/** The caller gives both to the library. The links are beside the summary, because an object of an older version answers without them. */
	async #withReferences(run: () => DocumentSummary | Promise<DocumentSummary>): Promise<Result<DocumentSummary> & { references?: References }> {
		const result = await toResult(run);
		if (!result.ok || !hasTables(this.ctx.storage.sql) || this.#isTrashed()) return result;
		this.#forgetToldReferences();
		const references = this.#references();
		return { ...result, ...(references && { references }) };
	}
	#forgetToldReferences(): void {
		this.#referencesAsked++;
		this.#storage().deleteRecord("host", "refs-hash");
	}
	/** The library has no links of this document. It gets them with the next push, which starts soon. */
	tellReferences(): Promise<Result<null>> {
		return toResult(() => {
			this.#requireActive();
			this.#forgetToldReferences();
			this.#libraryChanges++;
			this.#pushSoon();
			return null;
		});
	}

	#libraryIsBehind(): void {
		if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) return;
		this.#ensureAssetGcScheduled();
		this.#libraryChanges++;
		this.#pushSoon();
	}
	/** Marks the library as behind, and tells it once for all changes of the next second. */
	#pushSoon(): void {
		const storage = this.#storage();
		// Both also while the timer runs: an alarm can have told the library meanwhile, without this change, and is used up then.
		if (!storage.getRecord("host", "library-behind")) storage.putRecord("host", "library-behind", true);
		// If this object stops before the timer fires, or the library cannot be reached, the alarm does it.
		this.ctx.waitUntil(this.#wakeAt(Date.now() + LIBRARY_RETRY_MS));
		this.#libraryTimer ??= setTimeout(() => {
			this.#libraryTimer = null;
			this.ctx.waitUntil(this.#updateLibrary());
		}, LIBRARY_DELAY_MS);
	}
	/** One at a time, so that an older summary never arrives after a newer one. */
	#updateLibrary(): Promise<void> {
		this.#libraryPush ??= this.#pushToLibrary().finally(() => {
			this.#libraryPush = undefined;
		});
		return this.#libraryPush;
	}
	/** The mark goes only when the library has the newest state. */
	async #pushToLibrary(): Promise<void> {
		const isBehind = () => hasTables(this.ctx.storage.sql) && !this.#isTrashed() && Boolean(this.#storage().getRecord("host", "library-behind"));
		if (!isBehind()) return;
		let told: number | undefined;
		let answer: LibraryAnswer | undefined;
		try {
			const library = this.env.LIBRARY_DO.getByName(await libraryName(this.#requireActive().uid));
			if (!isBehind()) return;
			told = this.#libraryChanges;
			const asked = this.#referencesAsked;
			const references = this.#references();
			const isNew = references !== undefined && references.refsHash !== this.#storage().getRecord("host", "refs-hash");
			// From here on the library can have either. If the answer gets lost, going back to the earlier links must not look like no change.
			if (isNew) this.#storage().deleteRecord("host", "refs-hash");
			answer = (await library.update(this.#open().authority.summary(), isNew ? references : undefined)) as LibraryAnswer | undefined;
			// Only what the library says it has: a push that failed, or that an older library took without the links, is repeated.
			if (isNew && answer?.refsHash === references.refsHash && asked === this.#referencesAsked && hasTables(this.ctx.storage.sql)) {
				this.#storage().putRecord("host", "refs-hash", references.refsHash);
			}
		} catch (error) {
			console.error(JSON.stringify({ event: "documents.library_update_failed", error: String(error) }));
			if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) return;
			this.#storage().putRecord("host", "library-behind", true);
			await this.#wakeAt(Date.now() + LIBRARY_RETRY_MS);
			return;
		}
		if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) return;
		// The library still moves the document out of Trash, and takes nothing until that is done.
		if (answer?.stored === false) return this.#wakeAt(Date.now() + LIBRARY_RETRY_MS);
		if (this.#libraryChanges === told) this.#storage().deleteRecord("host", "library-behind");
		else this.#pushSoon();
	}

	#wakeAt(at: number): Promise<void> {
		return this.#alarm.wakeAt(at);
	}
	override async alarm(): Promise<void> {
		if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) {
			const reason = this.#isTrashed() ? "The document was moved to Trash" : "The document was deleted";
			for (const ws of this.ctx.getWebSockets()) ws.close(CLOSE_DELETED, reason);
			return;
		}
		await this.#updateLibrary();
		await this.#deliverPendingBatches();
		const now = Date.now();
		let oldest = Number.POSITIVE_INFINITY;
		for (const ws of this.ctx.getWebSockets()) {
			const { openedAt } = ws.deserializeAttachment() as Attachment;
			if (now - openedAt >= MAX_SOCKET_AGE_MS) ws.close(CLOSE_CHECK_AGAIN, "Connect again");
			else oldest = Math.min(oldest, openedAt);
		}
		if (Number.isFinite(oldest)) await this.#wakeAt(oldest + MAX_SOCKET_AGE_MS);
		if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) return;
		try {
			const next = await this.#open().maintain();
			if (next !== undefined) await this.#wakeAt(next);
		} catch (error) {
			// Deleted meanwhile: nothing is left to maintain.
			if (hasTables(this.ctx.storage.sql) && !this.#isTrashed()) throw error;
		}
		if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) return;
		const storage = this.#storage();
		const assetGcAt = storage.getRecord("host", "asset-gc-at");
		const assetGcLast = storage.getRecord("host", "asset-gc-last");
		const scheduledAt = typeof assetGcAt === "number" && Number.isFinite(assetGcAt) ? assetGcAt : undefined;
		const shouldSweep =
			(scheduledAt !== undefined && now >= scheduledAt) ||
			(scheduledAt === undefined && assetGcLast === undefined && this.#assetsRaw().length > 0);
		if (shouldSweep) {
			try {
				const sweep = unwrap(await this.sweepUnreferencedAssets(now));
				if (sweep.nextEligibleAt !== undefined) await this.#wakeAt(sweep.nextEligibleAt);
			} catch (error) {
				console.error(JSON.stringify({ event: "documents.asset_gc_failed", error: String(error) }));
				if (hasTables(this.ctx.storage.sql) && !this.#isTrashed()) {
					const failures = Number(storage.getRecord("host", "asset-gc-failures") ?? 0);
					const retryAt = now + Math.min(ASSET_GC_MAX_RETRY_MS, ASSET_GC_RETRY_MS * 2 ** failures);
					storage.putRecord("host", "asset-gc-failures", failures + 1);
					storage.putRecord("host", "asset-gc-at", retryAt);
					await this.#wakeAt(retryAt);
				}
			}
		} else if (scheduledAt !== undefined && scheduledAt > now) {
			await this.#wakeAt(scheduledAt);
		}
		this.#scheduleDeliveryWake();
	}

	// ------------------------------------------------------------------ live connections

	disconnect(): void {
		for (const ws of this.ctx.getWebSockets()) ws.close(CLOSE_CHECK_AGAIN, "Connect again");
	}

	#connection(ws: WebSocket): HubConnection {
		let connection = this.#connections.get(ws);
		if (!connection) {
			connection = {
				send: (data) => {
					try {
						ws.send(data);
					} catch {
						// The socket closed in between; `webSocketClose` follows.
					}
				},
				close: (code, reason) => ws.close(code, reason),
				get clientId() {
					return (ws.deserializeAttachment() as Attachment).clientId;
				},
				set clientId(clientId) {
					const attachment = ws.deserializeAttachment() as Attachment;
					ws.serializeAttachment({ ...attachment, ...(clientId !== undefined && { clientId }) } satisfies Attachment);
				},
				get kept() {
					return (ws.deserializeAttachment() as Attachment).kept;
				},
				set kept(kept) {
					const { kept: _old, ...attachment } = ws.deserializeAttachment() as Attachment;
					ws.serializeAttachment({ ...attachment, ...(kept !== undefined && { kept }) } satisfies Attachment);
				},
			};
			this.#connections.set(ws, connection);
		}
		return connection;
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
		const { 0: client, 1: server } = new WebSocketPair();
		const refusal = await toResult(() => {
			this.#requireActive();
			if (this.ctx.getWebSockets().length >= LIMITS.socketsPerDocument) throw new DocumentError("unavailable", "Too many windows have this document open");
		});
		if (!refusal.ok) {
			// As a close code, because a browser does not show the status of a failed handshake.
			server.accept();
			server.close(
				refusal.error === "not_found" || refusal.error === "deleted" ? CLOSE_DELETED : 1013,
				refusal.error === "deleted" ? "The document was moved to Trash" : refusal.message,
			);
			return new Response(null, { status: 101, webSocket: client });
		}
		const openedAt = Date.now();
		// First, so that no connection exists that signing out would not find.
		const { uid, id } = this.#requireActive();
		await this.env.LIBRARY_DO.getByName(await libraryName(uid)).connected(id, openedAt + 2 * MAX_SOCKET_AGE_MS);
		if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) {
			server.accept();
			server.close(CLOSE_DELETED, this.#isTrashed() ? "The document was moved to Trash" : "The document was deleted");
			return new Response(null, { status: 101, webSocket: client });
		}
		this.ctx.acceptWebSocket(server);
		server.serializeAttachment({ openedAt } satisfies Attachment);
		await this.#wakeAt(openedAt + MAX_SOCKET_AGE_MS);
		return new Response(null, { status: 101, webSocket: client });
	}
	override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void {
		if (ws.readyState !== WebSocket.OPEN) return;
		if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) {
			ws.close(CLOSE_DELETED, this.#isTrashed() ? "The document was moved to Trash" : "The document was deleted");
			return;
		}
		if (typeof data !== "string") {
			this.#open().hub.receive(this.#connection(ws), new Uint8Array(data));
			return;
		}
		let parsed: { t?: string; n?: number; command?: { type?: string; batchId?: string } } | undefined;
		try {
			parsed = JSON.parse(data) as typeof parsed;
		} catch {
			parsed = undefined;
		}
		const commandType = parsed?.t === "command" ? parsed.command?.type : undefined;
		if (parsed?.t === "command" && typeof parsed.n === "number" && (commandType === "batch.quickSend" || commandType === "batch.create" || commandType === "batch.send")) {
			const n = parsed.n;
			const command = parsed.command as unknown as QuickSendCommand | BatchSendInput;
			this.ctx.waitUntil(
				(async () => {
					try {
						const result = command.type === "batch.quickSend" ? await this.#quickSend(command as QuickSendCommand) : await this.#sendBatch(command as BatchSendInput);
						ws.send(JSON.stringify({ t: "ack", n, result }));
					} catch (error) {
						if (error instanceof DocumentError) ws.send(JSON.stringify({ t: "nack", n, ...toWireError(error) }));
						else ws.send(JSON.stringify({ t: "nack", n, error: "unavailable", message: String(error) }));
					}
				})(),
			);
			return;
		}
		if (parsed?.t === "hello") this.#ensureMessageMetadata();
		const before = parsed?.t === "command" ? this.#messageSnapshot() : undefined;
		const beforeProposals =
			commandType === "proposal.accept" || commandType === "proposal.reject"
				? this.#openProposalSnapshot()
				: undefined;
		this.#open().hub.receive(this.#connection(ws), data);
		if (before) this.#normalizeAfter(before);
		if (beforeProposals && (commandType === "proposal.accept" || commandType === "proposal.reject")) {
			this.#projectSettledProposals(commandType, beforeProposals);
		}
	}
	/** The runtime answers the close by itself (compatibility date 2026-04-07 and later). */
	override webSocketClose(ws: WebSocket): void {
		this.#left(ws);
	}
	override webSocketError(ws: WebSocket): void {
		this.#left(ws);
	}
	#left(ws: WebSocket): void {
		// The connections of a deleted or trashed document close after it is gone or inactive.
		if (hasTables(this.ctx.storage.sql) && !this.#isTrashed()) this.#open().hub.left(this.#connection(ws));
	}

	// ------------------------------------------------------------------ the owner

	summary(): Promise<Result<DocumentSummary>> {
		return toResult(() => {
			this.#requireActive();
			return this.#open().authority.summary();
		});
	}
	execute(command: DocumentCommand | QuickSendCommand | BatchSendInput): Promise<Result<JsonValue>> {
		return toResult(async () => {
			this.#requireActive();
			const type = (command as { type?: string }).type;
			if (type === "batch.quickSend") return (await this.#quickSend(command as QuickSendCommand)) as unknown as JsonValue;
			if (type === "batch.create" || type === "batch.send") return (await this.#sendBatch(command as BatchSendInput)) as unknown as JsonValue;
			const before = this.#messageSnapshot();
			const beforeProposals =
				type === "proposal.accept" || type === "proposal.reject"
					? this.#openProposalSnapshot()
					: undefined;
			const result = this.#open().authority.execute(command as DocumentCommand);
			if (before) this.#normalizeAfter(before);
			if (beforeProposals && (type === "proposal.accept" || type === "proposal.reject")) {
				this.#projectSettledProposals(type, beforeProposals);
			}
			return result as JsonValue;
		});
	}
	async #quickSend(command: QuickSendCommand): Promise<StoredBatch> {
		const { id: docId } = this.#identity();
		const storage = this.#storage();
		const result = await executeQuickSend(storage, docId, command, {
			now: Date.now(),
			edgeAvailable: this.#edgeBound(),
			summary: this.#open().authority.summary(),
			preArmDelivery: (at) => this.#preArmDeliveryAlarm(at),
		});
		if (!result.existing) {
			for (const threadId of result.changedThreads) this.#publishThread(threadId);
			this.#publish({ type: "batch", batch: result.batch });
		}
		if (result.delivery?.status === "pending") {
			this.#scheduleDeliveryWake();
			this.ctx.waitUntil(this.#deliverPendingBatches());
		}
		return result.batch;
	}
	async #sendBatch(command: BatchSendInput): Promise<StoredBatch> {
		const { id: docId } = this.#identity();
		const storage = this.#storage();
		const result = await executeBatchSend(storage, docId, command, {
			now: Date.now(),
			edgeAvailable: this.#edgeBound(),
			summary: this.#open().authority.summary(),
			preArmDelivery: (at) => this.#preArmDeliveryAlarm(at),
		});
		if (!result.existing) {
			for (const threadId of result.changedThreads) this.#publishThread(threadId);
			this.#publish({ type: "batch", batch: result.batch });
		}
		if (result.delivery?.status === "pending") {
			this.#scheduleDeliveryWake();
			this.ctx.waitUntil(this.#deliverPendingBatches());
		}
		return result.batch;
	}
	listVersions(cursor?: string, limit?: number): Promise<Result<{ items: DocumentVersion[]; next?: string; fallen?: FallenText[] }>> {
		return toResult(() => {
			this.#requireActive();
			return this.#open().authority.listVersions(cursor, limit);
		});
	}
	versionState(id: string): Promise<Result<Uint8Array>> {
		return toResult(() => {
			this.#requireActive();
			return this.#open().versionState(id);
		});
	}
	exportAs(format: string): Promise<Result<{ bytes: Uint8Array; mimeType: string; extension: string }>> {
		return toResult(() => {
			this.#requireActive();
			return this.#open().exportAs(format, { get: (id) => this.#readAsset(id) });
		});
	}

	/** What a picture is drawn from. `assets` says which files exist and how large they are. */
	pictureSource(): Promise<Result<{ type: string; state: Uint8Array; assets: AssetRef[] }>> {
		return toResult(() => ({ type: this.#requireActive().type, state: this.#open().pictureState(), assets: this.#assets() }));
	}

	// ------------------------------------------------------------------ files

	#assetsRaw(): StoredAssetRecord[] {
		return createSqlStorage(this.ctx.storage).listRecords("asset") as unknown as StoredAssetRecord[];
	}
	#assets(): AssetRef[] {
		return this.#assetsRaw().map(({ id, mimeType, size }) => ({ id, mimeType, size }));
	}
	async #assetKey(id: string): Promise<string> {
		const identity = this.#identity();
		return (await assetPrefix(identity.uid, identity.id)) + id;
	}
	putAsset(id: string | undefined, bytes: Uint8Array, mimeType: string): Promise<Result<AssetRef>> {
		return toResult(async () => {
			const { type } = this.#requireActive();
			if (!acceptsAsset(type, mimeType)) throw new DocumentError("invalid_request", `Files of type ${mimeType || "(none)"} are not supported`);
			if (bytes.byteLength === 0) throw new DocumentError("invalid_request", "The file is empty");
			if (bytes.byteLength > LIMITS.assetBytes) throw new DocumentError("too_large", `A file is at most ${LIMITS.assetBytes} bytes`, { limit: LIMITS.assetBytes });
			const hash = await sha256Hex(bytes);
			if (id !== undefined && id !== hash) throw new DocumentError("invalid_request", "The file does not match its id");
			while (this.#deletingAssets.has(hash)) {
				await this.#deletingAssets.get(hash);
			}
			this.#requireActive();
			this.#assetWriteEpoch++;
			this.#storage().deleteRecord("host", "asset-gc-failures");
			this.#activeUploads.set(hash, (this.#activeUploads.get(hash) ?? 0) + 1);
			try {
				// Read again after the file was stored: another request can have brought the same bytes meanwhile.
				const stored = (): AssetRef | undefined => {
					const known = this.#assetsRaw().find((asset) => asset.id === hash);
					if (!known) return undefined;
					const now = Date.now();
					const nextMime = isBetterKnown(known.mimeType, mimeType) ? mimeType : known.mimeType;
					const updated: StoredAssetRecord = {
						id: known.id,
						mimeType: nextMime,
						size: known.size,
						uploadedAt: Math.max(known.uploadedAt ?? 0, now),
					};
					createSqlStorage(this.ctx.storage).putRecord("asset", hash, { ...updated });
					return { id: updated.id, mimeType: updated.mimeType, size: updated.size };
				};
				const known = stored();
				if (known) {
					await this.#scheduleAssetGc(Date.now() + UNREFERENCED_ASSET_GRACE_MS + 1);
					return known;
				}
				const total = this.#assetsRaw().reduce((sum, asset) => sum + asset.size, 0);
				if (total + bytes.byteLength > LIMITS.assetBytesPerDocument) {
					throw new DocumentError("too_large", `The files of a document are at most ${LIMITS.assetBytesPerDocument} bytes`, { limit: LIMITS.assetBytesPerDocument });
				}
				const key = await this.#assetKey(hash);
				// Before the file is stored: if this object stops right after that, no record tells of it, and only the sweep finds it.
				await this.#scheduleAssetGc(Date.now() + UNREFERENCED_ASSET_GRACE_MS + 1);
				this.#requireActive();
				await this.env.DOCUMENT_ASSETS.put(key, bytes, { httpMetadata: { contentType: mimeType } });
				if (!hasTables(this.ctx.storage.sql)) {
					// Deleted while the file was on its way.
					await this.env.DOCUMENT_ASSETS.delete(key);
					throw new DocumentError("deleted", "The document was deleted");
				}
				if (this.#isTrashed()) {
					if (!this.#assetsRaw().some((asset) => asset.id === hash)) await this.env.DOCUMENT_ASSETS.delete(key);
					throw new DocumentError("deleted", "This document is in Trash");
				}
				const meanwhile = stored();
				if (meanwhile) {
					await this.#scheduleAssetGc(Date.now() + UNREFERENCED_ASSET_GRACE_MS + 1);
					return meanwhile;
				}
				const uploadedAt = Date.now();
				const asset: AssetRef = { id: hash, mimeType, size: bytes.byteLength };
				createSqlStorage(this.ctx.storage).putRecord("asset", hash, { ...asset, uploadedAt });
				await this.#scheduleAssetGc(uploadedAt + UNREFERENCED_ASSET_GRACE_MS + 1);
				return asset;
			} finally {
				const remaining = (this.#activeUploads.get(hash) ?? 1) - 1;
				if (remaining <= 0) this.#activeUploads.delete(hash);
				else this.#activeUploads.set(hash, remaining);
			}
		});
	}
	async #readAsset(id: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
		const asset = this.#assets().find((a) => a.id === id);
		const object = asset && (await this.env.DOCUMENT_ASSETS.get(await this.#assetKey(id)));
		if (!asset || !object) throw new DocumentError("not_found", "This file is not part of the document");
		return { bytes: new Uint8Array(await object.arrayBuffer()), mimeType: asset.mimeType };
	}
	getAsset(id: string): Promise<Result<{ bytes: Uint8Array; mimeType: string }>> {
		return toResult(() => {
			this.#requireActive();
			return this.#readAsset(id);
		});
	}

	/** Read-only breakdown of this document's R2 assets into referenced, recent-unreferenced, and reclaimable past grace. */
	storageSummary(now = Date.now()): Promise<Result<DocumentStorageSummary>> {
		return toResult(async () => {
			const { uid, id } = this.#requireActive();
			const r2Objects = await listDocumentAssetsInR2(this.env.DOCUMENT_ASSETS, await assetPrefix(uid, id));
			this.#requireActive();
			const liveYDoc = this.#open().liveDoc?.();
			const referenced = collectReferencedAssetIds(this.ctx.storage.sql, liveYDoc, this.#openProposalsForGc());
			const assetRecords = new Map(this.#assetsRaw().map((asset) => [asset.id, asset]));
			let totalBytes = 0;
			let referencedAssets = 0;
			let referencedBytes = 0;
			let unreferencedRecentAssets = 0;
			let unreferencedRecentBytes = 0;
			let reclaimableAssets = 0;
			let reclaimableBytes = 0;
			for (const obj of r2Objects) {
				totalBytes += obj.size;
				if (referenced.has(obj.assetId)) {
					referencedAssets++;
					referencedBytes += obj.size;
					continue;
				}
				const record = assetRecords.get(obj.assetId);
				const effectiveUploadedMs = Math.max(obj.uploadedMs, record?.uploadedAt ?? 0);
				if (now - effectiveUploadedMs <= UNREFERENCED_ASSET_GRACE_MS) {
					unreferencedRecentAssets++;
					unreferencedRecentBytes += obj.size;
				} else {
					reclaimableAssets++;
					reclaimableBytes += obj.size;
				}
			}
			return {
				totalAssets: r2Objects.length,
				totalBytes,
				referencedAssets,
				referencedBytes,
				unreferencedRecentAssets,
				unreferencedRecentBytes,
				reclaimableAssets,
				reclaimableBytes,
			};
		});
	}

	/**
	 * Fail-closed mark-and-sweep of unreferenced R2 `DOCUMENT_ASSETS` older than `UNREFERENCED_ASSET_GRACE_MS`.
	 * Aborts with ZERO deletions on concurrent uploads, trash/purge transitions, or any SQLite/Yjs scan failure.
	 */
	sweepUnreferencedAssets(now = Date.now()): Promise<Result<AssetSweepResult>> {
		return toResult(async () => {
			const { uid, id } = this.#requireActive();
			const epochBefore = this.#assetWriteEpoch;
			const hadActiveUploads = this.#activeUploads.size > 0;
			const r2Objects = await listDocumentAssetsInR2(this.env.DOCUMENT_ASSETS, await assetPrefix(uid, id));
			if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) {
				return {
					scannedR2Objects: r2Objects.length,
					referencedCount: 0,
					preservedRecentCount: 0,
					deletedAssetIds: [],
					reclaimedBytes: 0,
				};
			}
			if (this.#assetWriteEpoch !== epochBefore) {
				const retryAt = now + LIBRARY_RETRY_MS;
				await this.#scheduleAssetGc(retryAt);
				return {
					scannedR2Objects: r2Objects.length,
					referencedCount: 0,
					preservedRecentCount: 0,
					deletedAssetIds: [],
					reclaimedBytes: 0,
					nextEligibleAt: retryAt,
					skippedDueToConcurrentWrite: true,
				};
			}

			// Synchronous fail-closed scan (zero awaits): any throw aborts with ZERO deletions.
			const liveYDoc = this.#open().liveDoc?.();
			const referenced = collectReferencedAssetIds(this.ctx.storage.sql, liveYDoc, this.#openProposalsForGc());
			const assetRecords = new Map(this.#assetsRaw().map((asset) => [asset.id, asset]));

			let referencedCount = 0;
			let preservedRecentCount = 0;
			let nextEligibleAt: number | undefined;
			const eligible: R2AssetObject[] = [];

			for (const obj of r2Objects) {
				if (referenced.has(obj.assetId)) {
					referencedCount++;
					continue;
				}
				if (this.#activeUploads.has(obj.assetId)) {
					preservedRecentCount++;
					const candidate = now + UNREFERENCED_ASSET_GRACE_MS + 1;
					nextEligibleAt = nextEligibleAt === undefined ? candidate : Math.min(nextEligibleAt, candidate);
					continue;
				}
				const record = assetRecords.get(obj.assetId);
				const effectiveUploadedMs = Math.max(obj.uploadedMs, record?.uploadedAt ?? 0);
				if (now - effectiveUploadedMs <= UNREFERENCED_ASSET_GRACE_MS) {
					preservedRecentCount++;
					const candidate = effectiveUploadedMs + UNREFERENCED_ASSET_GRACE_MS + 1;
					nextEligibleAt = nextEligibleAt === undefined ? candidate : Math.min(nextEligibleAt, candidate);
					continue;
				}
				eligible.push(obj);
			}

			const deletedAssetIds: string[] = [];
			let reclaimedBytes = 0;
			const BATCH_SIZE = 1_000;
			for (let offset = 0; offset < eligible.length; offset += BATCH_SIZE) {
				if (!hasTables(this.ctx.storage.sql) || this.#isTrashed()) break;
				let batch = eligible.slice(offset, offset + BATCH_SIZE);
				if (offset > 0) {
					if (this.#assetWriteEpoch !== epochBefore) {
						const retryAt = now + LIBRARY_RETRY_MS;
						nextEligibleAt = nextEligibleAt === undefined ? retryAt : Math.min(nextEligibleAt, retryAt);
						break;
					}
					// Re-scan references synchronously after an earlier async R2 delete batch so edits interleaved
					// across the await boundary cannot have newly referenced an asset in a subsequent batch.
					const freshReferenced = collectReferencedAssetIds(this.ctx.storage.sql, this.#open().liveDoc?.(), this.#openProposalsForGc());
					batch = batch.filter((obj) => !freshReferenced.has(obj.assetId) && !this.#activeUploads.has(obj.assetId));
					if (batch.length === 0) continue;
				}
				let resolveBatch!: () => void;
				const batchDone = new Promise<void>((resolve) => {
					resolveBatch = resolve;
				});
				for (const obj of batch) this.#deletingAssets.set(obj.assetId, batchDone);
				try {
					// Delete SQLite asset records FIRST (crash-safe: frees quota and ensures future re-upload writes R2).
					this.ctx.storage.transactionSync(() => {
						for (const obj of batch) {
							this.ctx.storage.sql.exec("DELETE FROM records WHERE kind = 'asset' AND id = ?", obj.assetId);
						}
					});
					await this.env.DOCUMENT_ASSETS.delete(batch.map((obj) => obj.key));
					for (const obj of batch) {
						deletedAssetIds.push(obj.assetId);
						reclaimedBytes += obj.size;
					}
				} finally {
					for (const obj of batch) {
						if (this.#deletingAssets.get(obj.assetId) === batchDone) {
							this.#deletingAssets.delete(obj.assetId);
						}
					}
					resolveBatch();
				}
			}

			if (hasTables(this.ctx.storage.sql) && !this.#isTrashed()) {
				const storage = this.#storage();
				storage.putRecord("host", "asset-gc-last", now);
				storage.deleteRecord("host", "asset-gc-failures");
				// The list can lack the file of an upload that was on its way at any time of this sweep, and its answer can get lost.
				if (hadActiveUploads || this.#activeUploads.size > 0 || this.#assetWriteEpoch !== epochBefore) nextEligibleAt ??= now + UNREFERENCED_ASSET_GRACE_MS + 1;
				if (nextEligibleAt !== undefined) {
					storage.putRecord("host", "asset-gc-at", nextEligibleAt);
					await this.#wakeAt(nextEligibleAt);
				} else {
					storage.deleteRecord("host", "asset-gc-at");
				}
			}

			return {
				scannedR2Objects: r2Objects.length,
				referencedCount,
				preservedRecentCount,
				deletedAssetIds,
				reclaimedBytes,
				...(nextEligibleAt !== undefined && { nextEligibleAt }),
			};
		});
	}

	// ------------------------------------------------------------------ output of a compilation

	setOutputReport(report: DocumentOutputReport): Promise<Result<null>> {
		return toResult(() => {
			this.#requireActive();
			this.#open().setOutputReport(report);
			return null;
		});
	}
	/** One object that is overwritten. Its name is no asset id, so it is never taken for a file of the document. */
	putOutput(bytes: Uint8Array): Promise<Result<null>> {
		return toResult(async () => {
			this.#requireActive();
			this.#open().requireOutput();
			const key = await this.#assetKey("output");
			await this.env.DOCUMENT_ASSETS.put(key, bytes);
			if (!hasTables(this.ctx.storage.sql)) {
				await this.env.DOCUMENT_ASSETS.delete(key);
				throw new DocumentError("deleted", "The document was deleted");
			}
			if (this.#isTrashed()) throw new DocumentError("deleted", "This document is in Trash");
			return null;
		});
	}
	getOutput(): Promise<Result<Uint8Array | null>> {
		return toResult(async () => {
			this.#requireActive();
			const object = await this.env.DOCUMENT_ASSETS.get(await this.#assetKey("output"));
			return object && new Uint8Array(await object.arrayBuffer());
		});
	}

	// ------------------------------------------------------------------ CSV

	#csv(): CsvHost {
		this.#requireActive();
		const { csv } = this.#open();
		if (!csv) throw new DocumentError("unsupported_type", "Only tables read and write CSV files");
		return csv;
	}
	csvReceive(importId: string, index: number, bytes: Uint8Array): Promise<Result<null>> {
		return toResult(async () => {
			const csv = this.#csv();
			csv.receive(importId, index, bytes);
			const expiry = csv.nextExpiry();
			if (expiry !== undefined) await this.#wakeAt(expiry);
			return null;
		});
	}
	csvCommit(importId: string, input: CsvCommit): Promise<Result<ImportResult>> {
		return toResult(() => this.#csv().commit(importId, input));
	}
	csvCancel(importId: string): Promise<Result<null>> {
		return toResult(async () => {
			const csv = this.#csv();
			await csv.cancel(importId);
			const expiry = csv.nextExpiry();
			if (expiry !== undefined) await this.#wakeAt(expiry);
			return null;
		});
	}
	csvExport(input: CsvExport): Promise<Result<ReadableStream<Uint8Array>>> {
		return toResult(async () => {
			const stream = this.#csv().export(input);
			await this.#wakeAt(Date.now() + EXPORT_IDLE_MS);
			return stream;
		});
	}

	// ------------------------------------------------------------------ agents

	/** `open`: some window shows the document, so a new state will be compiled. */
	agentOutput(agent: AgentRef): Promise<Result<AgentOutputView & { open: boolean }>> {
		return toResult(() => {
			this.#requireActive();
			const host = this.#open();
			const view = host.agentOutput();
			host.hub.showAgent(agent);
			return { ...view, open: this.ctx.getWebSockets().length > 0 };
		});
	}
	agentRead(
		agent: AgentRef,
		request: ReadRequest,
		scripts = false,
	): Promise<Result<ReadResult & { summary: DocumentSummary; help: string; seen?: number }>> {
		return toResult(() => {
			this.#requireActive();
			const host = this.#open();
			const summary = host.authority.summary();
			const topic = typeof request.options?.help === "string" ? request.options.help : undefined;
			const guide = scripts && topic && scriptHelp(summary.type, topic);
			if (guide) return { summary, help: guide, content: "" };
			const result = host.agentRead(request, scripts, agent);
			host.hub.showAgent(agent);
			return { ...result, summary };
		});
	}
	#attachChangeAttribution(changeId: string, attribution: Attribution | undefined): void {
		if (!hasAttribution(attribution) || !hasTables(this.ctx.storage.sql)) return;
		const storage = this.#storage();
		storage.transaction(() => {
			const record = storage.getRecord("change", changeId) as unknown as Record<string, JsonValue> | undefined;
			if (record && typeof record === "object") storage.putRecord("change", changeId, { ...record, attribution: attribution as unknown as JsonValue });
		});
	}
	#attachMessageAttribution(threadId: string, messageId: string, attribution: Attribution | undefined): void {
		if (!hasAttribution(attribution) || !hasTables(this.ctx.storage.sql)) return;
		const storage = this.#storage();
		storage.transaction(() => {
			const thread = storage.getRecord("thread", threadId) as unknown as StoredThread | undefined;
			if (!thread) return;
			let changed = false;
			const messages = (thread.messages ?? []).map((message) => {
				if (message.id !== messageId) return message;
				changed = true;
				return { ...message, attribution } satisfies StoredThreadMessage;
			});
			if (changed) storage.putRecord("thread", threadId, { ...thread, messages } as unknown as JsonValue);
		});
	}
	agentScript(input: ScriptCall & { actor?: DocsActor; attribution?: Attribution; policy?: BotMutationPolicy }): Promise<Result<ScriptAnswer>> {
		return toResult(async () => {
			this.#requireActive();
			const { actor, attribution, policy, ...scriptInput } = input;
			const host = this.#open();
			const assertAllowed = () => {
				if (policy) assertBotMutationPolicy(host.authority.summary().agentWrites ?? "direct", policy);
			};
			assertAllowed();
			if (host.authority.summary().agentWrites === "review" && !["slides", "diagram", "table"].includes(host.authority.summary().type))
				throw new DocumentError("forbidden", "Use document_edit to propose changes in Review mode.");
			const timeZone = calendarZone(scriptInput, host.authority.ownerZone);
			const before = this.#messageSnapshot();
			const answer = await host.runScript({ ...scriptInput, timeZone }, () => this.#open(), assertAllowed);
			this.#attachChangeAttribution(answer.changeId ?? scriptInput.changeId, attribution);
			if (before) this.#normalizeAfter(before);
			if (answer.status === "applied" || answer.status === "proposed") this.#open().hub.showAgent(input.agent);
			if (answer.status === "proposed" && answer.proposals?.length) {
				const summary = this.#open().authority.summary();
				const docLabel = summary.title?.trim() || this.#identity().id;
				const botId = actor?.kind === "bot" ? actor.botId : undefined;
				const convId = input.agent.conversationId?.trim() || undefined;
				const nodeId = input.agent.nodeId?.trim() || undefined;
				const note = typeof scriptInput.summary === "string" && scriptInput.summary.trim() ? scriptInput.summary.trim() : undefined;
				this.#projectDocProposals(
					answer.proposals.map((p) => ({
						proposalId: p.id,
						projRev: p.revision,
						state: "open",
						title: `Proposed edit to ${docLabel}`,
						...(note ? { body: note } : {}),
						...(convId ? { convId } : {}),
						...(botId ? { botId } : {}),
						...(nodeId ? { nodeId } : {}),
						...(actor ? { actor } : {}),
						...(attribution ? { attribution } : {}),
					})),
				);
			}
			return answer;
		});
	}
	agentEdit(input: {
		agent: AgentRef;
		turnId: string;
		changeId: string;
		ops: AgentOp[];
		proposal?: string;
		actor?: DocsActor;
		attribution?: Attribution;
		policy?: BotMutationPolicy;
	}): Promise<Result<{ change: AgentChange; output: string; proposed?: true; proposals?: { id: string; revision: number }[] }>> {
		return toResult(() => {
			this.#requireActive();
			const { actor, attribution, policy, ...editInput } = input;
			const host = this.#open();
			if (policy) assertBotMutationPolicy(host.authority.summary().agentWrites ?? "direct", policy);
			const result = host.agentEdit(editInput) as {
				change: AgentChange;
				output: string;
				proposed?: true;
				proposals?: { id: string; revision: number }[];
			};
			this.#attachChangeAttribution(result.change.id, attribution);
			host.hub.showAgent(input.agent, result.change.anchors[0]);
			if (result.proposed && result.proposals?.length) {
				const summary = host.authority.summary();
				const docLabel = summary.title?.trim() || this.#identity().id;
				const botId = actor?.kind === "bot" ? actor.botId : undefined;
				const convId = input.agent.conversationId?.trim() || undefined;
				const nodeId = input.agent.nodeId?.trim() || undefined;
				const body = result.change.summary?.trim() || undefined;
				this.#projectDocProposals(
					result.proposals.map((p) => ({
						proposalId: p.id,
						projRev: p.revision,
						state: "open",
						title: `Proposed edit to ${docLabel}`,
						...(body ? { body } : {}),
						...(convId ? { convId } : {}),
						...(botId ? { botId } : {}),
						...(nodeId ? { nodeId } : {}),
						...(actor ? { actor } : {}),
						...(attribution ? { attribution } : {}),
					})),
				);
			}
			const change = hasAttribution(attribution) ? ({ ...result.change, attribution } as unknown as AgentChange) : result.change;
			return { ...result, change };
		});
	}
	agentComments(input: { agent: AgentRef; batchId?: string; status?: "open" | "resolved" | "all" }): Promise<Result<AgentCommentsView>> {
		return toResult(() => {
			this.#requireActive();
			const view = this.#open().authority.agentComments(input);
			this.#open().hub.showAgent(input.agent);
			return view;
		});
	}
	agentReply(input: { agent: AgentRef; threadId: string; messageId: string; text: string; attribution?: Attribution }): Promise<Result<null>> {
		return toResult(() => {
			this.#requireActive();
			const { attribution, ...replyInput } = input;
			const before = this.#messageSnapshot();
			this.#open().authority.agentReply(replyInput);
			this.#attachMessageAttribution(replyInput.threadId, replyInput.messageId, attribution);
			if (before) this.#normalizeAfter(before);
			else this.#publishThread(replyInput.threadId);
			this.#open().hub.showAgent(input.agent);
			return null;
		});
	}
}
