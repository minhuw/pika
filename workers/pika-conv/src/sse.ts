import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	Conversation,
	ConversationView,
	ConversationWatch,
	EntryRecord,
	LiveState,
} from "@earendil-works/pi-durable";
import { utf8ByteLength } from "./auth.ts";
import { normalizeEntryForWire } from "./rescue.ts";
import {
	SSE_IDLE_CLOSE_MS,
	SSE_MAX_DO_BUFFER_BYTES,
	SSE_MAX_SNAPSHOT_BYTES,
	SSE_MAX_SUBSCRIBER_QUEUE_BYTES,
	SSE_MAX_SUBSCRIBERS,
} from "./types.ts";

const textEncoder = new TextEncoder();

interface SseSubscriber {
	id: number;
	controller: ReadableStreamDefaultController<Uint8Array>;
	queuedBytes: number;
	closed: boolean;
	afterEntry?: number;
	cleanupAbort?: () => void;
}

interface PreviousLiveSnapshot {
	running: boolean;
	compacting: boolean;
	textLenByIndex: Map<number, number>;
	thinkingLenByIndex: Map<number, number>;
	toolCallSeen: Set<number>;
	toolStatusByCallId: Map<string, string>;
	lastEntryId: number;
	messageId: string;
}

function clampUtf8Prefix(text: string, maxBytes: number): string {
	if (utf8ByteLength(text) <= maxBytes) return text;
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) lo = mid;
		else hi = mid - 1;
	}
	let cut = text.slice(0, lo);
	if (cut.length > 0) {
		const code = cut.charCodeAt(cut.length - 1);
		if (code >= 0xd800 && code <= 0xdbff) cut = cut.slice(0, -1);
	}
	return cut;
}

function extractStreamingFromLive(live: LiveState): { streamingText: string; streamingThinking: string } {
	const msg = live.generation?.message as AssistantMessage | undefined;
	if (!msg || !Array.isArray(msg.content)) {
		return { streamingText: "", streamingThinking: "" };
	}
	let streamingText = "";
	let streamingThinking = "";
	for (const block of msg.content) {
		if (block.type === "text" && typeof block.text === "string") {
			streamingText += block.text;
		} else if (block.type === "thinking" && typeof block.thinking === "string") {
			streamingThinking += block.thinking;
		}
	}
	return { streamingText, streamingThinking };
}

function formatSseFrame(event: string, data: unknown): Uint8Array {
	const serialized = JSON.stringify(data);
	return textEncoder.encode(`event: ${event}\ndata: ${serialized}\n\n`);
}

function extractLiveState(view: ConversationView): LiveState {
	const doc = view.docs["pi.live"];
	return (doc && typeof doc === "object" ? doc : {}) as LiveState;
}

export function computeStatusFromView(view: ConversationView, sealed: boolean, paused = false): string {
	if (sealed) return "idle";
	const live = extractLiveState(view);
	if (live.run !== undefined) return "running";
	if (paused) return "paused";
	if (live.runFailure !== undefined) {
		return live.runFailure.reason === "aborted" ? "interrupted" : "error";
	}
	const inbox = view.docs["pi.inbox"] as { items?: unknown[] } | undefined;
	if (Array.isArray(inbox?.items) && inbox.items.length > 0) return "queued";
	return "idle";
}

/**
 * Manages ONE shared DO-level `conversation.watch(chordCtx, { min: 10, max: 20 })` fanning out
 * to `<= 8` SSE subscribers with strict memory caps (`<= 192 KiB` initial snapshot, `<= 256 KiB`
 * per-subscriber queue, `<= 2 MiB` per-DO buffer), `resync_required` on slow subscribers or
 * oversized updates, and `15 s` `idle_close` for DO hibernation (RFC-010 §4.3.2).
 */
export class CloudSseHub {
	readonly #conversationId: string;
	#idleCloseMs: number;
	#subscribers = new Map<number, SseSubscriber>();
	#pendingSubCount = 0;
	#nextSubId = 1;
	#totalBufferedBytes = 0;
	#watch: ConversationWatch | undefined;
	#watchOpening: Promise<ConversationWatch> | undefined;
	#prev: PreviousLiveSnapshot | undefined;
	#idleTimer: ReturnType<typeof setTimeout> | undefined;
	#sealedGetter: () => boolean;
	#pausedGetter: () => boolean;
	#evictedTo: () => number;
	#disposed = false;

	constructor(
		conversationId: string,
		sealedGetter: () => boolean,
		idleCloseMs = SSE_IDLE_CLOSE_MS,
		pausedGetter: () => boolean = () => false,
		evictedTo: () => number = () => 0,
	) {
		this.#conversationId = conversationId;
		this.#sealedGetter = sealedGetter;
		this.#idleCloseMs = idleCloseMs;
		this.#pausedGetter = pausedGetter;
		this.#evictedTo = evictedTo;
	}

	get subscriberCount(): number {
		return this.#subscribers.size + this.#pendingSubCount;
	}

	get hasActiveWatch(): boolean {
		return this.#watch !== undefined;
	}

	setIdleCloseMs(ms: number): void {
		this.#idleCloseMs = ms;
	}

	async subscribe(
		conversation: Conversation,
		chordCtx: Context,
		opts: { afterEntry?: number; signal?: AbortSignal },
	): Promise<Response> {
		if (this.#disposed) {
			return new Response(JSON.stringify({ error: "conversation_closing" }), {
				status: 503,
				headers: { "content-type": "application/json", "cache-control": "no-store" },
			});
		}
		// Reserve subscriber slot SYNCHRONOUSLY BEFORE `await #ensureWatch(...)` so > 8 concurrent
		// subscribers can never all pass the cap check during first-watch open (Astra P2-02).
		if (this.#subscribers.size + this.#pendingSubCount >= SSE_MAX_SUBSCRIBERS) {
			return new Response(JSON.stringify({ error: "too_many_sse_subscribers" }), {
				status: 429,
				headers: { "content-type": "application/json", "cache-control": "no-store" },
			});
		}

		this.#pendingSubCount++;
		let reserved = true;
		const releaseReservation = () => {
			if (reserved) {
				reserved = false;
				this.#pendingSubCount = Math.max(0, this.#pendingSubCount - 1);
			}
		};

		let watch: ConversationWatch;
		try {
			watch = await this.#ensureWatch(conversation, chordCtx);
		} catch (err) {
			releaseReservation();
			if (this.#subscribers.size === 0 && this.#pendingSubCount === 0) {
				void this.#stopWatch();
			}
			throw err;
		}

		if (this.#disposed) {
			releaseReservation();
			if (this.#subscribers.size === 0 && this.#pendingSubCount === 0) {
				void this.#stopWatch();
			}
			return new Response(JSON.stringify({ error: "conversation_closing" }), {
				status: 503,
				headers: { "content-type": "application/json", "cache-control": "no-store" },
			});
		}

		if (opts.signal?.aborted) {
			releaseReservation();
			if (this.#subscribers.size === 0 && this.#pendingSubCount === 0) {
				void this.#stopWatch();
			}
			const empty = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.close();
				},
			});
			return new Response(empty, {
				status: 200,
				headers: {
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-cache, no-store",
				},
			});
		}

		const initialView = watch.value;
		const subId = this.#nextSubId++;

		let sub!: SseSubscriber;
		let stream: ReadableStream<Uint8Array>;
		try {
			stream = new ReadableStream<Uint8Array>({
				start: (controller) => {
					sub = {
						id: subId,
						controller,
						queuedBytes: 0,
						closed: false,
						afterEntry: opts.afterEntry,
					};
					// Atomically transfer reserved slot into active subscribers map
					this.#subscribers.set(subId, sub);
					releaseReservation();

					if (opts.signal) {
						const onAbort = () => this.#removeSubscriber(subId);
						if (opts.signal.aborted) {
							this.#removeSubscriber(subId);
							return;
						}
						opts.signal.addEventListener("abort", onAbort, { once: true });
						sub.cleanupAbort = () => opts.signal?.removeEventListener("abort", onAbort);
					}

					// Emit initial `event: snapshot` strictly capped at <= 192 KiB!
					const snapshotPayload = this.#buildBoundedSnapshot(initialView, opts.afterEntry);
					this.#enqueueFrame(sub, "snapshot", snapshotPayload);

					const status = computeStatusFromView(initialView, this.#sealedGetter(), this.#pausedGetter());
					const live = extractLiveState(initialView);
					const isCompacting = Array.isArray(live.compactions) && live.compactions.length > 0;
					if (status === "idle" && !isCompacting) {
						this.#armIdleCloseTimer();
					} else {
						this.#clearIdleCloseTimer();
					}
				},
				pull: () => {
					// Credit back queued bytes as consumer drains the stream
					if (sub && !sub.closed && sub.queuedBytes > 0) {
						this.#totalBufferedBytes = Math.max(0, this.#totalBufferedBytes - sub.queuedBytes);
						sub.queuedBytes = 0;
					}
				},
				cancel: () => {
					this.#removeSubscriber(subId);
				},
			});
		} catch (err) {
			releaseReservation();
			if (this.#subscribers.size === 0 && this.#pendingSubCount === 0) {
				void this.#stopWatch();
			}
			throw err;
		}

		return new Response(stream, {
			status: 200,
			headers: {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache, no-store",
				connection: "keep-alive",
				"x-accel-buffering": "no",
			},
		});
	}

	async closeAll(reason?: string): Promise<void> {
		this.#disposed = true;
		this.#clearIdleCloseTimer();
		for (const sub of [...this.#subscribers.values()]) {
			if (reason && !sub.closed) {
				try {
					sub.controller.enqueue(formatSseFrame(reason, { conversationId: this.#conversationId }));
				} catch {
					// ignore closed stream
				}
			}
			this.#removeSubscriber(sub.id);
		}
		await this.#stopWatch();
	}

	async #ensureWatch(conversation: Conversation, chordCtx: Context): Promise<ConversationWatch> {
		if (this.#watch) return this.#watch;
		if (this.#watchOpening) return this.#watchOpening;

		this.#watchOpening = (async () => {
			const watch = await conversation.watch(chordCtx, { min: 10, max: 20 });
			this.#watch = watch;
			this.#prev = this.#captureLiveSnapshot(watch.value);
			watch.start(async (call) => {
				if (call.kind === "failed") {
					this.#broadcastResync("watch_failed");
					return;
				}
				this.#handleViewUpdate(call.value, call.ops.length > 0 && call.ops[0]?.[0] === "r");
			});
			return watch;
		})().finally(() => {
			this.#watchOpening = undefined;
		});

		return this.#watchOpening;
	}

	async #stopWatch(): Promise<void> {
		const w = this.#watch;
		this.#watch = undefined;
		this.#prev = undefined;
		if (w) {
			await w.stop().catch(() => {});
		}
	}

	#fitsSnapshotByteCap(payload: Record<string, unknown>): boolean {
		return formatSseFrame("snapshot", payload).byteLength <= SSE_MAX_SNAPSHOT_BYTES;
	}

	#buildCompactOrMinimalSnapshot(opts: {
		status: string;
		sealed: boolean;
		compacting: boolean;
		lastEntryId: number;
		viewBefore: number | null;
		streamingText: string;
		streamingThinking: string;
		live: LiveState;
		usage: unknown;
		afterEntry?: number;
	}): Record<string, unknown> {
		const gapField = opts.afterEntry !== undefined ? { gapFromEntry: opts.afterEntry } : {};
		const compact: Record<string, unknown> = {
			conversationId: this.#conversationId,
			status: opts.status,
			sealed: opts.sealed,
			compacting: opts.compacting,
			lastEntryId: opts.lastEntryId,
			before: opts.viewBefore,
			entries: [],
			items: [],
			streamingText: clampUtf8Prefix(opts.streamingText, 32 * 1024),
			streamingThinking: clampUtf8Prefix(opts.streamingThinking, 32 * 1024),
			live: {
				run: opts.live.run,
				runFailure: opts.live.runFailure,
				compactions: opts.live.compactions,
			},
			usage: opts.usage,
			snapshotTruncated: true,
			...gapField,
		};
		if (this.#fitsSnapshotByteCap(compact)) {
			return compact;
		}

		// Tier 2 fallback: JSON escaping amplification on streaming text/thinking or large live/usage metadata
		// exceeded 192 KiB -> strip heavy fields while retaining cursor & bounded status metadata.
		const stripped: Record<string, unknown> = {
			conversationId: this.#conversationId,
			status: opts.status,
			sealed: opts.sealed,
			compacting: opts.compacting,
			lastEntryId: opts.lastEntryId,
			before: opts.viewBefore,
			entries: [],
			items: [],
			streamingText: "",
			streamingThinking: "",
			live: {
				...(opts.live.run ? { run: { taskId: opts.live.run.taskId, turns: opts.live.run.turns } } : {}),
				...(opts.live.runFailure
					? {
							runFailure: {
								taskId: opts.live.runFailure.taskId,
								reason: opts.live.runFailure.reason,
							},
						}
					: {}),
			},
			usage: null,
			snapshotTruncated: true,
			...gapField,
		};
		if (this.#fitsSnapshotByteCap(stripped)) {
			return stripped;
		}

		// Tier 3 guaranteed minimal fallback (strictly <= 192 KiB on ALL inputs)
		return {
			conversationId: this.#conversationId,
			status: opts.status,
			sealed: opts.sealed,
			lastEntryId: opts.lastEntryId,
			snapshotTruncated: true,
			...gapField,
		};
	}

	#buildBoundedSnapshot(view: ConversationView, afterEntry?: number): Record<string, unknown> {
		const sealed = this.#sealedGetter();
		const status = computeStatusFromView(view, sealed, this.#pausedGetter());
		const live = extractLiveState(view);
		const viewBefore = Number(view.before ?? this.#evictedTo()) || null;
		const lastEntryId = view.entries.length > 0 ? Number(view.entries.at(-1)!.id) : 0;
		const { streamingText, streamingThinking } = extractStreamingFromLive(live);
		const compacting = Array.isArray(live.compactions) && live.compactions.length > 0;
		const usage = view.docs["pi.usage"] ?? null;

		// P1-04: detect when client's reconnect cursor (`afterEntry` / `Last-Event-ID`) falls strictly
		// before the bounded watch window's coverage (`view.before`). Never send a misleadingly clean
		// partial slice `[131..140]` that would cause Web to skip missed entries `[101..130]`!
		const hasReconnectGap =
			afterEntry !== undefined && viewBefore !== null && afterEntry < viewBefore;

		if (hasReconnectGap) {
			return this.#buildCompactOrMinimalSnapshot({
				status,
				sealed,
				compacting,
				lastEntryId,
				viewBefore,
				streamingText,
				streamingThinking,
				live,
				usage,
				afterEntry,
			});
		}

		const filteredEntries = (
			afterEntry !== undefined
				? view.entries.filter((e) => Number(e.id) > afterEntry)
				: view.entries
		).map((e) => normalizeEntryForWire(e));

		const full: Record<string, unknown> = {
			conversationId: this.#conversationId,
			status,
			sealed,
			compacting,
			lastEntryId,
			before: viewBefore,
			entries: filteredEntries,
			items: filteredEntries,
			streamingText,
			streamingThinking,
			live,
			usage,
			snapshotTruncated: false,
		};

		if (this.#fitsSnapshotByteCap(full)) {
			return full;
		}

		// Exceeds 192 KiB -> enforce exact final serialized UTF-8 byte cap <= 192 KiB via tiered fallback (Astra P2-02)
		return this.#buildCompactOrMinimalSnapshot({
			status,
			sealed,
			compacting,
			lastEntryId,
			viewBefore,
			streamingText,
			streamingThinking,
			live,
			usage,
			afterEntry,
		});
	}

	#captureLiveSnapshot(view: ConversationView): PreviousLiveSnapshot {
		const live = extractLiveState(view);
		const textLenByIndex = new Map<number, number>();
		const thinkingLenByIndex = new Map<number, number>();
		const toolCallSeen = new Set<number>();
		const toolStatusByCallId = new Map<string, string>();

		const msg = live.generation?.message as AssistantMessage | undefined;
		if (msg && Array.isArray(msg.content)) {
			msg.content.forEach((block, idx) => {
				if (block.type === "text") textLenByIndex.set(idx, block.text.length);
				else if (block.type === "thinking") thinkingLenByIndex.set(idx, block.thinking.length);
				else if (block.type === "toolCall") toolCallSeen.add(idx);
			});
		}
		if (Array.isArray(live.tools)) {
			for (const slot of live.tools) {
				toolStatusByCallId.set(slot.callId, slot.status);
			}
		}
		const lastEntryId = view.entries.length > 0 ? Number(view.entries.at(-1)!.id) : 0;
		const messageId = live.run ? `run_${live.run.taskId}_a${live.generation?.attempt ?? 1}` : "msg";
		return {
			running: live.run !== undefined,
			compacting: Array.isArray(live.compactions) && live.compactions.length > 0,
			textLenByIndex,
			thinkingLenByIndex,
			toolCallSeen,
			toolStatusByCallId,
			lastEntryId,
			messageId,
		};
	}

	#handleViewUpdate(view: ConversationView, isRootReplacement: boolean): void {
		if (this.#subscribers.size === 0) return;

		if (isRootReplacement && utf8ByteLength(JSON.stringify(view)) > SSE_MAX_SUBSCRIBER_QUEUE_BYTES) {
			this.#broadcastResync("oversized_root_replacement");
			return;
		}

		const prev = this.#prev ?? this.#captureLiveSnapshot(view);
		const live = extractLiveState(view);
		const isRunning = live.run !== undefined;
		const isCompacting = Array.isArray(live.compactions) && live.compactions.length > 0;
		const agentId = this.#conversationId;

		// 1. Run start transition
		if (!prev.running && isRunning) {
			this.#broadcast("agent_start", { type: "agent_start", agentId });
		}

		// 1b. Compaction lifecycle transitions
		if (!prev.compacting && isCompacting) {
			const active = live.compactions![0];
			this.#broadcast("compaction_start", {
				type: "compaction_start",
				agentId,
				conversationId: this.#conversationId,
				...(active ? { taskId: Number(active.taskId), trigger: active.trigger } : {}),
			});
		} else if (prev.compacting && !isCompacting) {
			this.#broadcast("compaction_end", {
				type: "compaction_end",
				agentId,
				conversationId: this.#conversationId,
				aborted: false,
				...(live.compactionFailure ? { error: live.compactionFailure.error } : {}),
			});
		}

		// 2. Streaming partial deltas (matching `packages/pika-node/src/agent-host.ts` and `apps/web` event shapes)
		const partial = live.generation?.message as AssistantMessage | undefined;
		const messageId = live.run ? `run_${live.run.taskId}_a${live.generation?.attempt ?? 1}` : prev.messageId;
		if (partial && Array.isArray(partial.content)) {
			if (prev.messageId !== messageId) {
				prev.textLenByIndex.clear();
				prev.thinkingLenByIndex.clear();
				prev.toolCallSeen.clear();
				this.#broadcast("message_start", { type: "message_start", agentId, message: { role: "assistant" } });
			}
			partial.content.forEach((block, contentIndex) => {
				if (block.type === "text") {
					const oldLen = prev.textLenByIndex.get(contentIndex) ?? 0;
					if (block.text.length > oldLen) {
						const delta = block.text.slice(oldLen);
						this.#broadcast("message_update", {
							type: "message_update",
							agentId,
							messageId,
							contentIndex,
							kind: "text_delta",
							delta,
							assistantMessageEvent: {
								type: "text_delta",
								contentIndex,
								delta,
							},
						});
					}
				} else if (block.type === "thinking") {
					const oldLen = prev.thinkingLenByIndex.get(contentIndex) ?? 0;
					if (block.thinking.length > oldLen) {
						const delta = block.thinking.slice(oldLen);
						this.#broadcast("message_update", {
							type: "message_update",
							agentId,
							messageId,
							contentIndex,
							kind: "thinking_delta",
							delta,
							assistantMessageEvent: {
								type: "thinking_delta",
								contentIndex,
								delta,
							},
						});
					}
				} else if (block.type === "toolCall" && !prev.toolCallSeen.has(contentIndex)) {
					const toolName = block.name.slice(0, 128);
					this.#broadcast("message_update", {
						type: "message_update",
						agentId,
						messageId,
						contentIndex,
						kind: "toolcall_start",
						delta: "",
						toolName,
						assistantMessageEvent: {
							type: "toolcall_start",
							contentIndex,
							delta: "",
							toolName,
						},
					});
				}
			});
		}

		// 3. Tool slot transitions
		if (Array.isArray(live.tools)) {
			for (const slot of live.tools) {
				const oldStatus = prev.toolStatusByCallId.get(slot.callId);
				if (oldStatus !== slot.status) {
					if (slot.status === "running") {
						this.#broadcast("tool_execution_start", {
							type: "tool_execution_start",
							agentId,
							toolCallId: slot.callId,
							toolName: slot.name.slice(0, 256),
						});
					} else if (slot.status === "done") {
						let isError = false;
						if (slot.entry !== undefined) {
							const resultEntry = view.entries.find((e) => Number(e.id) === Number(slot.entry));
							const firstMsg = resultEntry?.model?.[0] as { isError?: unknown } | undefined;
							isError = Boolean(firstMsg?.isError);
						} else {
							const byCallId = view.entries.find(
								(e) =>
									e.kind === "pi.tool-result" &&
									(e.model?.[0] as { toolCallId?: unknown } | undefined)?.toolCallId === slot.callId,
							);
							if (byCallId) {
								isError = Boolean((byCallId.model?.[0] as { isError?: unknown } | undefined)?.isError);
							} else {
								// Per pi-durable `finishSlot`: missing `slot.entry` indicates faulted/orphaned tool task
								isError = true;
							}
						}
						this.#broadcast("tool_execution_end", {
							type: "tool_execution_end",
							agentId,
							toolCallId: slot.callId,
							toolName: slot.name.slice(0, 256),
							isError,
						});
					} else if (oldStatus !== undefined) {
						this.#broadcast("tool_execution_update", {
							type: "tool_execution_update",
							agentId,
							toolCallId: slot.callId,
							toolName: slot.name.slice(0, 256),
						});
					}
				}
			}
		}

		// 4. Newly appended committed entries
		const newEntries: EntryRecord[] = view.entries.filter((e) => Number(e.id) > prev.lastEntryId);
		for (const rawEntry of newEntries) {
			const entry = normalizeEntryForWire(rawEntry);
			if (rawEntry.kind === "pi.assistant") {
				this.#broadcast("message_end", {
					type: "message_end",
					agentId,
					id: entry.id,
					entryId: entry.entryId,
					role: "assistant",
					message: entry.message ?? { role: "assistant" },
					entry,
				});
			}
			this.#broadcast("entry_appended", { type: "entry_appended", agentId, entry });
		}

		// 5. Run end / settled transition
		const status = computeStatusFromView(view, this.#sealedGetter(), this.#pausedGetter());
		if (prev.running && !isRunning) {
			const aborted = live.runFailure?.reason === "aborted";
			this.#broadcast("agent_end", { type: "agent_end", agentId, aborted });
			this.#broadcast("agent_settled", { type: "agent_settled", agentId, aborted });
		}
		this.#broadcast("status", {
			type: "status",
			conversationId: this.#conversationId,
			status,
			sealed: this.#sealedGetter(),
			lastError: live.runFailure?.detail ?? null,
		});

		this.#prev = this.#captureLiveSnapshot(view);

		// 6. Idle close timer management
		if (status === "idle" && !isCompacting) {
			this.#armIdleCloseTimer();
		} else {
			this.#clearIdleCloseTimer();
		}
	}

	#broadcast(event: string, data: unknown): void {
		const frame = formatSseFrame(event, data);
		if (frame.byteLength > SSE_MAX_SUBSCRIBER_QUEUE_BYTES) {
			this.#broadcastResync("oversized_update");
			return;
		}
		for (const sub of [...this.#subscribers.values()]) {
			this.#enqueueRawFrame(sub, frame);
		}
	}

	#broadcastResync(reason: string): void {
		for (const sub of [...this.#subscribers.values()]) {
			this.#sendResyncAndClose(sub, reason);
		}
	}

	#enqueueFrame(sub: SseSubscriber, event: string, data: unknown): void {
		const frame = formatSseFrame(event, data);
		this.#enqueueRawFrame(sub, frame);
	}

	#enqueueRawFrame(sub: SseSubscriber, frame: Uint8Array): void {
		if (sub.closed) return;
		if (
			sub.queuedBytes + frame.byteLength > SSE_MAX_SUBSCRIBER_QUEUE_BYTES ||
			this.#totalBufferedBytes + frame.byteLength > SSE_MAX_DO_BUFFER_BYTES
		) {
			this.#sendResyncAndClose(sub, "subscriber_queue_overflow");
			return;
		}
		try {
			sub.controller.enqueue(frame);
			sub.queuedBytes += frame.byteLength;
			this.#totalBufferedBytes += frame.byteLength;
		} catch {
			this.#removeSubscriber(sub.id);
		}
	}

	#sendResyncAndClose(sub: SseSubscriber, reason: string): void {
		if (sub.closed) return;
		try {
			sub.controller.enqueue(
				formatSseFrame("resync_required", { conversationId: this.#conversationId, reason }),
			);
		} catch {
			// ignore
		}
		this.#removeSubscriber(sub.id);
	}

	#removeSubscriber(subId: number): void {
		const sub = this.#subscribers.get(subId);
		if (!sub) return;
		this.#subscribers.delete(subId);
		sub.closed = true;
		sub.cleanupAbort?.();
		this.#totalBufferedBytes = Math.max(0, this.#totalBufferedBytes - sub.queuedBytes);
		sub.queuedBytes = 0;
		try {
			sub.controller.close();
		} catch {
			// already closed
		}
		if (this.#subscribers.size === 0 && this.#pendingSubCount === 0) {
			this.#clearIdleCloseTimer();
			void this.#stopWatch();
		}
	}

	#armIdleCloseTimer(): void {
		if (this.#idleTimer !== undefined || this.#subscribers.size === 0) return;
		this.#idleTimer = setTimeout(() => {
			this.#idleTimer = undefined;
			for (const sub of [...this.#subscribers.values()]) {
				if (!sub.closed) {
					try {
						sub.controller.enqueue(
							formatSseFrame("idle_close", { conversationId: this.#conversationId }),
						);
					} catch {
						// ignore
					}
				}
				this.#removeSubscriber(sub.id);
			}
		}, this.#idleCloseMs);
	}

	#clearIdleCloseTimer(): void {
		if (this.#idleTimer !== undefined) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = undefined;
		}
	}
}
