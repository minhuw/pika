/** The client half of a live document: local edits, their delivery, and the stores the UI reads. */
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as Y from "yjs";
import type { ConnectionState, DocumentOutputs, DocumentReview, DocumentSession, LocalOrigin, RemoteOrigin, RevertResult } from "./client.ts";
import type { DocumentCommand } from "./commands.ts";
import { createAssets, type SessionAssets } from "./document-assets.ts";
import { newId, toBase64 } from "./encoding.ts";
import type { Entry, Holder } from "@pika/outbox/outbox";
import { docAddress, editsOnlyHere, entryForItem, isSessionKind, type LocalStore, type RowPageItem, type TableItem, type UnsavedItem } from "./local.ts";
import { peersOf } from "./presence.ts";
import { decodeProposal, type ProposalEntry } from "./proposals.ts";
import type { DocumentsRemote, LiveConnection } from "./remote.ts";
import { isComplete, pageDocText, RowPages, rowUpdateFrame } from "./row-pages.ts";
import { createStore } from "./store.ts";
import type { RefusedEdit, RowId, SessionAnchors, TableSession } from "./table.ts";
import { TableCsv } from "./table-csv.ts";
import { isRangeEdit } from "./table-overlay.ts";
import { LiveTable, refusedEdit } from "./table-session.ts";
import { anchorsOf } from "./text.ts";
import type { ProposalDecision } from "./types.ts";
import {
	type AgentChange,
	type AgentRef,
	type CommentBatch,
	type DocAnchor,
	DocumentError,
	type DocumentSummary,
	type DocumentVersion,
	type FallenText,
	type JsonValue,
	type LostText,
	type PresenceEntry,
	type RefusedComment,
	type Store,
	type Thread,
} from "./types.ts";
import { createVersionSession, refuseChange } from "./version-session.ts";
import {
	type AgentPresence,
	type ClientMessage,
	decodeFrame,
	encodeFrame,
	FINAL_CLOSE_CODES,
	FRAME_AWARENESS,
	FRAME_PROPOSAL,
	FRAME_UPDATE,
	fromWireError,
	type ServerMessage,
	toWireError,
	WIRE_VERSION,
} from "./wire.ts";
import { currentClockOf, freshClientId, observeConfirmedClocks, rewriteUpdatePastWiped } from "./yjs-wipe.ts";

const PING = JSON.stringify({ t: "ping" } satisfies ClientMessage);
const PING_MS = 25_000;
const SILENCE_MS = 60_000;
/** An edit without a confirmation for this long, plus the time a slow line needs to carry it, means that the line is dead. */
const CONFIRM_MS = 10_000;
const SLOW_LINE_BYTES_PER_MS = 32;
const CHECK_MS = 1_000;
const SNAPSHOT_MS = 2_000;
const MERGED_UPDATE_BYTES = 1024 * 1024;
/** More text of others than this is stored as a snapshot, and not with the next own edit. */
const SEEN_BYTES = 64 * 1024;
/** The Yjs update of an item, and the row whose page it is for. */
function updateIn(item: UnsavedItem): { update: Uint8Array; rowId?: string } | undefined {
	return "update" in item ? item : "page" in item ? item.page : undefined;
}
const isOfTable = (item: UnsavedItem) => "table" in item || "page" in item;
/** Origin of the place of a new comment. */
const PLACE = { kind: "place" };
const nameOf = ({ quote, label }: DocAnchor): string => quote || label;
const LOADING: RemoteOrigin = { kind: "remote" };

export interface SessionOptions {
	remote: DocumentsRemote;
	local: LocalStore;
	/** The list of documents may have changed. */
	onSummary?: (summary: DocumentSummary) => void;
	onClosed?: () => void;
	/** What this device keeps of the document was marked as deleted, or is gone. */
	onLocal?: () => void;
	reconnectMs?: (attempt: number) => number;
	/**
	 * Only sends what waits, for nobody to look at: others do not see it as present, and a deleted document is left to the caller.
	 * It sends what still waits on this device once the connection is there, because another tab may have sent some of it.
	 */
	background?: boolean;
	/** Optional promise (e.g. a closing BackgroundSender holder) to await before this session's initial holder claims. */
	waitFor?: Promise<void>;
}
/** Time before attempt `n` to connect again. */
export const backoff = (n: number) => Math.min(15_000, 500 * 2 ** n) * (0.75 + Math.random() / 2);

const isPageData = (item: UnsavedItem, rowId: RowId): item is { page: RowPageItem } => "page" in item && item.page.rowId === rowId;
type Waiting = { resolve: (value: JsonValue | undefined) => void; reject: (error: DocumentError) => void };
const sameJson = (a: unknown, b: unknown): boolean => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === 0 && b.length === 0) || JSON.stringify(a) === JSON.stringify(b);
const sameConnection = (a: ConnectionState, b: ConnectionState): boolean =>
	a.state === b.state && a.unsavedUpdates === b.unsavedUpdates && a.persistedLocally === b.persistedLocally && a.atRisk === b.atRisk && a.error === b.error;

function overlay(threads: readonly Thread[], command: DocumentCommand, now: number): Thread[] {
	const change = (id: string, edit: (t: Thread) => Thread) => threads.map((t) => (t.id === id ? edit(t) : t));
	const message = (id: string, text: string) => ({ id, author: { kind: "owner" as const }, text, createdAt: now });
	switch (command.type) {
		case "thread.create":
			if (threads.some((t) => t.id === command.threadId)) return [...threads];
			return [
				...threads,
				{ id: command.threadId, anchor: command.anchor, status: "open", createdAt: now, messages: [message(command.messageId, command.text)] },
			];
		case "thread.reply":
			return change(command.threadId, (t) =>
				t.messages.some((m) => m.id === command.messageId) ? t : { ...t, messages: [...t.messages, message(command.messageId, command.text)] },
			);
		case "message.edit":
			return change(command.threadId, (t) => ({
				...t,
				messages: t.messages.map((m) => (m.id === command.messageId ? { ...m, text: command.text, editedAt: now } : m)),
			}));
		case "thread.delete":
			return threads.filter((t) => t.id !== command.threadId);
		case "thread.resolve":
			return change(command.threadId, (t) => ({ ...t, status: "resolved", resolvedAt: now }));
		case "thread.reopen":
			return change(command.threadId, ({ resolvedAt: _resolvedAt, ...t }) => ({ ...t, status: "open" }));
		default:
			return [...threads];
	}
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
	return a.length === b.length && a.every((item, i) => item === b[i]);
}

export class LiveSession implements DocumentSession {
	openedWithCards?: boolean;
	readonly id: string;
	readonly doc = new Y.Doc();
	readonly localOrigin: LocalOrigin = { kind: "local" };
	readonly awareness = new Awareness(this.doc);
	readonly readOnly = false;
	readonly summary = createStore<DocumentSummary | undefined>(undefined);
	readonly connection: Store<ConnectionState>;
	readonly presence = createStore<PresenceEntry[]>([]);
	readonly threads = createStore<Thread[]>([]);
	readonly changes = createStore<AgentChange[]>([]);
	readonly #entries = createStore<ProposalEntry[]>([]);
	readonly review: DocumentReview = {
		entries: this.#entries,
		setMode: async (mode) => {
			await this.#call({ type: "agent.writes", mode });
		},
		decide: async (action, items) => {
			// Finish sending the owner's typing first: the decision must see it.
			if (!this.#ready) throw new DocumentError("unavailable", "Reconnect before deciding proposals.");
			await this.flush();
			return (await this.#call({
				type: action === "accept" ? "proposal.accept" : "proposal.reject",
				items,
			})) as unknown as ProposalDecision;
		},
		reopen: async (item) => {
			await this.#call({ type: "proposal.reopen", item });
		},
		preview: (state) => {
			const summary = this.summary.get();
			if (!summary) throw new DocumentError("unavailable", "The document is not loaded yet");
			return createVersionSession(this.#options.remote, summary, { state });
		},
	};
	readonly batches = createStore<CommentBatch[]>([]);
	readonly assets: SessionAssets;
	readonly output: DocumentOutputs;

	readonly #options: SessionOptions;
	readonly #table: LiveTable;
	readonly #pages: RowPages;
	readonly #tag = newId("tab");
	#serverThreads: Thread[] = [];
	#serverChanges: AgentChange[] = [];
	#agents = new Map<string, AgentPresence>();
	/** Wire message number, byte size, and send timestamp for entries sent on this connection. Cleared on disconnect. */
	readonly #sent = new Map<string, { n: number; bytes?: number; at: number }>();
	readonly #net = createStore<{ state: ConnectionState["state"]; error?: DocumentError }>({ state: "connecting" });
	readonly #viewSources = new Set<() => void>();
	/** Pages whose kept edits are old enough to go as soon as nothing waits. */
	#pagesDue = new Set<RowId>();
	/** Captured Yjs update for a new comment's anchor so `createThread` writes place + command in one atomic write. */
	#pendingPlace: Uint8Array | undefined;
	/** What others wrote since the last snapshot, as far as it is not on this device: own edits can depend on it. */
	#seen: Uint8Array[] = [];
	/** The document was deleted, and all of it went into `#seen` for what was written after that. */
	#isWhole = false;
	readonly #refusedEdits: Store<readonly RefusedEdit[]>;
	readonly refusedComments: Store<readonly RefusedComment[]>;
	readonly lostTexts: Store<readonly LostText[]>;
	/** Containers deleted remotely while this session is open: local inserts into them are dropped by Yjs before `update`. */
	readonly #gone = new WeakSet<Y.AbstractType<unknown>>();
	/** Same-turn buffer coalescing synchronous keystrokes into a deleted container without ever copying an already-written entry. */
	readonly #pendingLost = new Map<string, { id: string; words: string }>();
	#lostFlushScheduled = false;
	#leavingPage = false;
	/** The words of each thread seen here: when a reply is refused, its thread is gone. */
	readonly #quotes = new Map<string, string>();
	readonly waitingEdits: Store<number | undefined>;
	#waiting = new Map<number, Waiting>();
	#counter = 0;
	#live: LiveConnection | undefined;
	/** True between the server's hello and the end of the connection. */
	#ready = false;
	#started = false;
	#attempt = 0;
	#lastHeard = 0;
	#closed = false;
	/** The answer to a rename made here. A summary from before it can still arrive. */
	#renamed: DocumentSummary | undefined;
	#timers = new Map<string, ReturnType<typeof setTimeout>>();
	readonly holder: ReturnType<typeof createStore<Holder>>;
	readonly #holderStops: (() => void)[] = [];
	readonly #confirmedClocks = new Map<number, number>();
	readonly #wipedClocks = new Map<number, number>();
	readonly #stopWiped: () => void;
	#flushers: Waiting[] = [];
	/** True once the active holder's initial claim (`holder.ready`) has finished, so older pending entries are sent first (Rule 2). */
	#holderReady = false;
	/** Writes to this device that have not ended. */
	readonly #writes = new Set<Promise<void>>();
	/** The browser lost its network. An open socket does not notice that for a long time. */
	readonly #lostNetwork = () => {
		if (this.#closed || this.#net.get().state === "rejected") return;
		if (this.#live) this.#drop("offline");
		else this.#setNet({ ...this.#net.get(), state: "offline" });
	};
	readonly #wake = () => {
		if (this.#started && !this.#live && !this.#closed && this.#net.get().state !== "rejected") this.#connect();
	};
	readonly #onPageHide = () => {
		this.#leavingPage = true;
		this.#flushPendingLost();
	};
	readonly #onPageShow = () => {
		this.#leavingPage = false;
	};
	readonly #onVisibilityChange = () => {
		const doc = (globalThis as { document?: { visibilityState?: string } }).document;
		if (doc?.visibilityState === "hidden") this.#flushPendingLost();
		else if (doc?.visibilityState === "visible") this.#leavingPage = false;
	};
	readonly #onFreeze = () => {
		this.#flushPendingLost();
	};

	get outbox() {
		return this.#options.local.outbox;
	}
	get #outbox() {
		return this.#options.local.outbox;
	}
	get #address() {
		return docAddress(this.id);
	}
	get #holder(): Holder {
		return this.holder.get();
	}
	/**
	 * Both exist from the start, but show only once the summary says that this is a table. A mode is mounted after `summary` is defined,
	 * so it never sees them come or go.
	 */
	get table(): TableSession | undefined {
		return this.summary.get()?.type === "table" ? this.#table : undefined;
	}
	get anchors(): SessionAnchors | undefined {
		return this.summary.get()?.type === "table" ? this.#table.anchors : undefined;
	}

	constructor(id: string, options: SessionOptions) {
		this.id = id;
		this.#options = options;
		this.assets = createAssets(options.remote, id);
		const { remote } = options;
		this.output = {
			report: (report) => remote.putOutputReport(id, report),
			save: (bytes) => remote.putOutput(id, bytes),
			load: () => remote.getOutput(id),
		};
		this.holder = createStore<Holder>(this.#openHolder(undefined, options.waitFor));
		this.connection = this.#derived<ConnectionState>(() => {
			const { state, error } = this.#net.get();
			const persistedLocally = this.#holder.persisted.get();
			const atRisk = this.#holder.atRisk.get();
			return {
				state,
				unsavedUpdates: this.#pendingEntries().length,
				persistedLocally,
				...(atRisk || !persistedLocally ? { atRisk } : {}),
				...(error && { error }),
			};
		}, sameConnection);
		this.waitingEdits = this.#derived<number | undefined>(() => editsOnlyHere(this.#pendingEntries(), this.table !== undefined));
		this.#refusedEdits = this.#derived<readonly RefusedEdit[]>(() => this.#computeRefusedEdits(), sameJson);
		this.refusedComments = this.#derived<readonly RefusedComment[]>(() => this.#computeRefusedComments(), sameJson);
		this.lostTexts = this.#derived<readonly LostText[]>(() => this.#computeLostTexts(), sameJson);
		this.#net.subscribe(() => this.#notifyViews());
		this.summary.subscribe(() => this.#notifyViews());
		this.#table = new LiveTable({
			connected: () => this.#ready,
			refusal: () => {
				const { state, error } = this.#net.get();
				if (this.#closed) return new DocumentError("unavailable", "The document was closed");
				return state === "rejected" ? (error ?? new DocumentError("unavailable", "This document is closed")) : undefined;
			},
			send: (message) => this.#send(message),
			sendNumbered: (message) => {
				const n = ++this.#counter;
				this.#send({ ...message, n } as ClientMessage);
				return n;
			},
			call: (message) => this.#ask((n) => ({ ...message, n }) as ClientMessage),
			enqueue: (table, replaces) => this.#enqueue({ table }, undefined, true, replaces),
			drop: (changeId) => this.#forgetEdit(changeId),
			mayHaveBeenSent: (changeId) => this.#holder.mayHaveBeenSent(changeId),
			refusePending: (changeId, _error, edit) => {
				this.#sent.delete(changeId);
				if (edit) {
					this.#putReturnedTable(edit);
				} else {
					this.#keepLocally(this.#holder.letGo([changeId], { because: "refused without words" }));
				}
			},
			deliver: () => this.#sendUnsaved(),
			openRowText: (rowId) => this.#pages.openText(rowId),
			refusedEdits: this.#refusedEdits,
			discardRefusedEdit: (changeId) => {
				const edit = this.#refusedEdits.get().find((e) => e.changeId === changeId);
				const rowId = edit?.page?.rowId;
				const keys: string[] = [];
				for (const entry of this.#allEntries()) {
					const item = entry.data as UnsavedItem;
					if (
						entry.id === changeId ||
						("table" in item && item.table.changeId === changeId) ||
						("refused" in item && item.refused.changeId === changeId) ||
						(rowId !== undefined && entry.kind === "page" && isPageData(item, rowId))
					) {
						keys.push(entry.id);
					}
				}
				if (rowId !== undefined) {
					this.#pagesDue.delete(rowId);
					this.#pages.withdrawn(rowId);
				}
				this.#discard(keys.length > 0 ? keys : [changeId]);
			},
			keepRefused: (edit) => this.#putReturnedTable(edit),
			csv: new TableCsv(options.remote, id),
		});
		this.#pages = new RowPages({
			connection: this.connection,
			summary: this.summary,
			assets: this.assets,
			open: (message) => {
				const n = ++this.#counter;
				this.#send({ t: "row.open", n, ...message });
				return n;
			},
			send: (message) => this.#send(message),
			sendFrame: (frame) => this.#live?.send(encodeFrame(frame)),
			enqueue: (rowId, update, base, refusal) => {
				const title = this.#table.titleOf(rowId);
				const isNew = title !== undefined && title !== this.#titleOnDevice(rowId);
				const { state, error } = this.#net.get();
				const over = state === "rejected" && error?.code === "deleted" ? error : undefined;
				if (refusal && !over) {
					this.#refusePage(rowId, refusal, true);
					return;
				}
				this.#enqueue({ page: { rowId, update, ...(base && { base }), ...(isNew && { title }) } }, undefined, !over);
				if (over) this.#markDeleted();
			},
			keep: (rowId, update) => {
				const key = `${this.#tag}:${++this.#counter}`;
				this.#keepLocally(this.#holder.write({ put: [entryForItem(key, { page: { rowId, update } }, { state: "confirmed", theirs: true })] }));
			},
			unsaved: (rowId) => this.#pendingEntries().filter(({ data }) => isPageData(data, rowId)).length,
			stored: (rowId) => this.#pageEntriesOnDevice(rowId).flatMap(({ item: { page } }) => [...(page.base ? [page.base] : []), page.update]),
			refuse: (rowId, error) => this.#refusePage(rowId, error),
			deliver: () => this.#sendUnsaved(),
		});
		// Catch only words typed locally into a container this page already knows was deleted remotely; Yjs drops them before `update`.
		this.doc.on("afterTransaction", (transaction: Y.Transaction) => {
			const { origin, deleteSet } = transaction;
			if (origin === LOADING || deleteSet.clients.size === 0) return;
			const isRemote = (origin as RemoteOrigin | null)?.kind === "remote";
			if (isRemote) {
				Y.iterateDeletedStructs(transaction, deleteSet, (struct) => {
					if (struct instanceof Y.Item && struct.content instanceof Y.ContentType) {
						this.#gone.add(struct.content.type);
					}
				});
				return;
			}
			const byContainer = new Map<string, string[]>();
			Y.iterateDeletedStructs(transaction, deleteSet, (struct) => {
				if (!(struct instanceof Y.Item)) return;
				if (struct.id.clock < (transaction.beforeState.get(struct.id.client) ?? 0)) return;
				let container: Y.AbstractType<unknown> | undefined;
				for (let at = struct.parent as Y.AbstractType<unknown> | null; at; at = at.parent) {
					if (this.#gone.has(at)) container = at;
				}
				if (!container?._item) return;
				if (!(struct.content instanceof Y.ContentString)) return;
				const key = `${container._item.id.client}:${container._item.id.clock}`;
				byContainer.set(key, [...(byContainer.get(key) ?? []), struct.content.str]);
			});
			let buffered = false;
			for (const [container, words] of byContainer) {
				const text = words.join("");
				if (!text) continue;
				const current = this.#pendingLost.get(container);
				if (current) current.words += text;
				else this.#pendingLost.set(container, { id: newId("lost"), words: text });
				buffered = true;
			}
			if (buffered) {
				this.#notifyViews();
				const doc = (globalThis as { document?: { visibilityState?: string } }).document;
				if (this.#leavingPage || doc?.visibilityState === "hidden") {
					this.#flushPendingLost();
				} else if (!this.#lostFlushScheduled) {
					this.#lostFlushScheduled = true;
					queueMicrotask(() => this.#flushPendingLost());
				}
			}
		});
		this.doc.on("update", (update: Uint8Array, origin: unknown) => {
			if (origin === PLACE) this.#pendingPlace = rewriteUpdatePastWiped(this.doc, update, this.#wipedClocks);
			else if ((origin as RemoteOrigin | null)?.kind !== "remote") {
				this.#enqueue({ update: rewriteUpdatePastWiped(this.doc, update, this.#wipedClocks) });
			} else if (origin !== LOADING) this.#seen.push(update);
			this.#later("snapshot", SNAPSHOT_MS, () => this.#saveSnapshot());
		});
		anchorsOf(this.doc).observe(() => this.#project());
		// Others ignore a state with clock 0, which is what a new Awareness starts with.
		this.awareness.setLocalState({});
		this.awareness.on("update", ({ added, updated, removed }: Record<"added" | "updated" | "removed", number[]>, origin: unknown) => {
			this.#showPresence();
			const mine = [...added, ...updated, ...removed].includes(this.doc.clientID);
			const joined = origin === "remote" && added.length > 0;
			if ((origin !== "remote" && mine && this.awareness.getStates().size > 1) || joined) this.#sendAwareness();
		});
		this.#bindHolder(this.holder.get());
		this.#stopWiped = this.#outbox.onWiped(this.#address, () => this.#onAddressWiped());
		globalThis.addEventListener?.("online", this.#wake);
		globalThis.addEventListener?.("offline", this.#lostNetwork);
		globalThis.addEventListener?.("pagehide", this.#onPageHide);
		globalThis.addEventListener?.("pageshow", this.#onPageShow);
		const doc = (globalThis as { document?: { addEventListener?(t: string, f: () => void): void } }).document;
		doc?.addEventListener?.("visibilitychange", this.#onVisibilityChange);
		doc?.addEventListener?.("freeze", this.#onFreeze);
		void this.#start();
	}

	#flushPendingLost(): void {
		this.#lostFlushScheduled = false;
		if (this.#closed || this.#pendingLost.size === 0) return;
		const batch = [...this.#pendingLost.entries()];
		this.#pendingLost.clear();
		const reason = "What it was written into was deleted elsewhere";
		this.#keepLocally(
			this.#holder.write({
				put: batch.map(([container, { id, words }]) => ({
					id,
					kind: "lost" as const,
					key: container,
					state: "returned" as const,
					words,
					reason,
					data: { refused: { changeId: id, message: reason, rows: [], lost: words } },
				})),
			}),
		);
	}

	/** After `outbox.removeAll` wipes unconfirmed local edits, rotate Yjs clientID so subsequent typing integrates on top of confirmed state. */
	#onAddressWiped(): void {
		if (this.#closed) return;
		if (this.#pendingLost.size > 0) {
			this.#pendingLost.clear();
			this.#notifyViews();
		}
		const oldClientId = this.doc.clientID;
		const confirmed = this.#confirmedClocks.get(oldClientId) ?? 0;
		const current = currentClockOf(this.doc, oldClientId);
		if (current > confirmed) {
			const prev = this.#wipedClocks.get(oldClientId);
			if (prev === undefined || confirmed < prev) this.#wipedClocks.set(oldClientId, confirmed);
		}
		removeAwarenessStates(this.awareness, [oldClientId], "local");
		const nextClientId = freshClientId(this.doc);
		this.doc.clientID = nextClientId;
		(this.awareness as { clientID: number }).clientID = nextClientId;
		this.awareness.setLocalState({});
		this.#seen = [];
		this.#pendingPlace = undefined;
		this.#pages.onWiped();
	}

	#setNet(next: { state: ConnectionState["state"]; error?: DocumentError }): void {
		const cur = this.#net.get();
		if (cur.state === next.state && cur.error === next.error) return;
		this.#net.set(next);
	}

	#notifyViews(): void {
		for (const check of [...this.#viewSources]) check();
	}

	#derived<T>(compute: () => T, same: (a: T, b: T) => boolean = Object.is): Store<T> {
		let initialized = false;
		let cached!: T;
		const listeners = new Set<() => void>();
		const read = (): T => {
			const next = compute();
			if (!initialized || !same(cached, next)) {
				cached = next;
				initialized = true;
			}
			return cached;
		};
		const check = () => {
			const prev = cached;
			const had = initialized;
			const next = compute();
			if (had && same(prev, next)) return;
			cached = next;
			initialized = true;
			for (const listener of [...listeners]) listener();
		};
		this.#viewSources.add(check);
		return {
			get: read,
			subscribe: (listener) => {
				if (!initialized) read();
				listeners.add(listener);
				return () => void listeners.delete(listener);
			},
		};
	}

	#openHolder(
		carryOver?: readonly Entry[] | readonly (readonly Entry[])[],
		waitFor?: Promise<void>,
		afterConflict?: boolean,
		claimOwnId?: string,
	): Holder {
		const opts: {
			carryOver?: readonly Entry[] | readonly (readonly Entry[])[];
			waitFor?: Promise<void>;
			afterConflict?: boolean;
			claimOwnId?: string;
		} = {};
		if (carryOver && carryOver.length > 0) opts.carryOver = carryOver;
		if (waitFor) opts.waitFor = waitFor;
		if (afterConflict) opts.afterConflict = true;
		if (claimOwnId) opts.claimOwnId = claimOwnId;
		return this.#outbox.open(this.#address, Object.keys(opts).length > 0 ? opts : undefined);
	}

	#bindHolder(holder: Holder): void {
		for (const stop of this.#holderStops.splice(0)) stop();
		this.#holderReady = false;
		void holder.ready.finally(() => {
			if (this.#closed || this.#holder !== holder) return;
			this.#holderReady = true;
			if (this.#ready) this.#sendUnsaved();
		});
		this.#holderStops.push(
			holder.persisted.subscribe(() => {
				this.#notifyViews();
				if (holder.persisted.get() && this.#confirmedKeys().length > 0 && !this.#closed) {
					this.#later("snapshot", SNAPSHOT_MS, () => this.#saveSnapshot());
				}
			}),
			holder.atRisk.subscribe(() => this.#notifyViews()),
			holder.entries.subscribe(() => this.#onEntriesChanged()),
			holder.onClaimed((entries) => this.#takeIn(entries)),
			holder.ended.subscribe(() => {
				const reason = holder.ended.get();
				if (reason && reason !== "closed" && !this.#closed) this.#reopenHolder(holder);
			}),
		);
		this.#notifyViews();
	}

	#onEntriesChanged(): void {
		this.#notifyViews();
		if (this.#pendingEntries().length === 0) {
			for (const waiting of this.#flushers.splice(0)) waiting.resolve(undefined);
		}
		this.#project();
	}

	#reopenHolder(previous: Holder): void {
		if (this.#closed) return;
		const carryGroups = previous.carryOverGroups();
		const carryEntries = carryGroups.flat();
		this.#sent.clear();
		const reason = previous.ended.get();
		const afterConflict = reason === "conflict" || previous.afterConflict || previous.placeGone;
		const claimOwnId = reason === "bfcache" && afterConflict && !previous.placeGone ? previous.id : undefined;
		const next = this.#openHolder(carryGroups, undefined, afterConflict, claimOwnId);
		this.#bindHolder(next);
		this.holder.set(next);
		if (carryEntries.length > 0) this.#takeIn(next.entries.get());
		this.#onEntriesChanged();
		void next.ready.then(() => {
			if (this.#closed || this.#holder !== next) return;
			this.#takeIn(next.entries.get());
			const ownedTableIds = new Set(
				this.#pendingEntries()
					.filter((e): e is Entry<{ table: TableItem }> => "table" in e.data)
					.map((e) => e.data.table.changeId),
			);
			if (this.#table.releaseUnowned(ownedTableIds) && this.#ready) this.#sendUnsaved();
		});
	}

	/**
	 * One path for start, late storage recovery, holder reopen, and dead-holder claim (Rule 2):
	 * takes in text, open row pages, tables, and comments first, then sends what is pending.
	 */
	#takeIn(entries: readonly Entry[]): void {
		if (this.#closed) return;
		const holderId = this.#holder.id;
		const sessionEntries = entries.filter(
			(entry) => entry.holder === holderId && isSessionKind(entry.kind) && (entry.state === "pending" || entry.state === "confirmed"),
		);
		if (sessionEntries.length === 0) return;
		const newTables: TableItem[] = [];
		const pageUpdates = new Map<RowId, Uint8Array[]>();
		let hasConfirmed = false;
		for (const entry of sessionEntries) {
			const item = entry.data as UnsavedItem;
			if ("update" in item) {
				Y.applyUpdate(this.doc, item.update, LOADING);
			} else if ("page" in item) {
				const list = pageUpdates.get(item.page.rowId) ?? [];
				if (item.page.base) list.push(item.page.base);
				list.push(item.page.update);
				pageUpdates.set(item.page.rowId, list);
			}
			if (entry.state === "pending") {
				if ("table" in item) {
					// Claimed range edits cannot be overlaid (their query is gone), but stay pending so the server
					// can answer once whether the entry's changeId was already accepted (Rule 6) or return query_lost.
					if (!("ops" in item.table && item.table.ops.some(isRangeEdit)) && !this.#table.overlay.find(item.table.changeId)) {
						newTables.push(item.table);
					}
				}
			} else if (entry.state === "confirmed") {
				if ("command" in item) {
					this.#serverThreads = overlay(this.#serverThreads, item.command, Date.now());
				}
				if (entry.kind !== "page") hasConfirmed = true;
			}
		}
		for (const [rowId, updates] of pageUpdates) this.#pages.takeIn(rowId, updates);
		if (newTables.length > 0) this.#table.restore(newTables);
		if (hasConfirmed) this.#later("snapshot", SNAPSHOT_MS, () => this.#saveSnapshot());
		if (this.#keptPageEntries().length > 0) this.#later("pages", SNAPSHOT_MS, () => this.#dropPages());
		this.#onEntriesChanged();
		if (this.#ready) this.#sendUnsaved();
	}

	async #start(): Promise<void> {
		try {
			const [saved] = await Promise.all([
				this.#options.local.loadSnapshot(this.id).catch((): Awaited<ReturnType<LocalStore["loadSnapshot"]>> => ({})),
				this.#holder.ready,
			]);
			if (this.#closed) return;
			if (saved.state) Y.applyUpdate(this.doc, saved.state, LOADING);
			if (saved.threads && !this.#ready) this.#serverThreads = saved.threads;
			if (saved.summary && !this.summary.get()) this.summary.set(this.#withTitle(saved.summary));
			this.#takeIn(this.#holder.entries.get());
			this.#onEntriesChanged();
		} catch {
			// Reported by holder.persisted when storage fails; continue connecting so the document stays usable.
		}
		this.#started = true;
		if (!this.#closed) this.#connect();
	}

	// ------------------------------------------------------------------ outbox views

	#allEntries(): readonly Entry[] {
		return this.#holder.entries.get();
	}
	#pendingEntries(): Entry<UnsavedItem>[] {
		const holderId = this.#holder.id;
		return this.#allEntries().filter(
			(entry): entry is Entry<UnsavedItem> => entry.holder === holderId && entry.state === "pending" && isSessionKind(entry.kind),
		);
	}
	#confirmedKeys(): string[] {
		const holderId = this.#holder.id;
		return this.#allEntries()
			.filter((entry) => entry.holder === holderId && entry.state === "confirmed" && entry.kind !== "page" && isSessionKind(entry.kind))
			.map((entry) => entry.id);
	}
	#keptPageEntries(): readonly Entry[] {
		const holderId = this.#holder.id;
		return this.#allEntries().filter((entry) => entry.holder === holderId && entry.kind === "page" && entry.state === "confirmed");
	}
	#pageEntriesOnDevice(rowId: RowId): { key: string; item: { page: RowPageItem } }[] {
		const holderId = this.#holder.id;
		return this.#allEntries().flatMap((entry) => {
			if (entry.holder !== holderId || entry.kind !== "page" || (entry.state !== "confirmed" && entry.state !== "pending")) return [];
			const item = entry.data as UnsavedItem;
			return isPageData(item, rowId) ? [{ key: entry.id, item }] : [];
		});
	}

	#deletedContext(): { isDeleted: boolean; deletedMsg: string } {
		const { state, error } = this.#net.get();
		return {
			isDeleted: state === "rejected" && error?.code === "deleted" && !this.#options.background,
			deletedMsg: error?.message ?? "The document does not exist",
		};
	}

	#computeRefusedEdits(): RefusedEdit[] {
		const entries = this.#allEntries();
		const { isDeleted, deletedMsg } = this.#deletedContext();
		const tableEdits: RefusedEdit[] = [];
		const pageEdits: RefusedEdit[] = [];
		const listedPageRows = new Set<RowId>();
		for (const entry of entries) {
			if (entry.kind === "table" && (entry.state === "returned" || (isDeleted && entry.state === "pending"))) {
				const item = entry.data as UnsavedItem;
				if ("refused" in item) {
					tableEdits.push(item.refused);
				} else if ("table" in item) {
					const reason = entry.state === "returned" ? (entry.reason ?? "Refused") : deletedMsg;
					tableEdits.push(("ops" in item.table ? refusedEdit(item.table, reason) : undefined) ?? { changeId: item.table.changeId, message: reason, rows: [] });
				}
			} else if (entry.kind === "page" && entry.state === "returned") {
				const item = entry.data as UnsavedItem;
				if ("page" in item) {
					listedPageRows.add(item.page.rowId);
					pageEdits.push({
						changeId: entry.id,
						message: entry.reason ?? "Refused",
						rows: [],
						page: { rowId: item.page.rowId, ...(item.page.title !== undefined && { title: item.page.title }), text: entry.words },
					});
				} else if ("refused" in item && item.refused.page) {
					listedPageRows.add(item.refused.page.rowId);
					pageEdits.push(item.refused);
				}
			}
		}
		if (isDeleted) {
			for (const entry of entries) {
				if (entry.kind !== "page" || entry.state !== "pending") continue;
				const item = entry.data as UnsavedItem;
				if (!("page" in item) || listedPageRows.has(item.page.rowId)) continue;
				const { rowId } = item.page;
				listedPageRows.add(rowId);
				const title = this.#titleOnDevice(rowId) ?? this.#table.titleOf(rowId);
				pageEdits.push({
					changeId: entry.id,
					message: deletedMsg,
					rows: [],
					page: { rowId, ...(title !== undefined && { title }), text: this.#pageText(rowId) },
				});
			}
		}
		return [...tableEdits, ...pageEdits];
	}

	#computeRefusedComments(): RefusedComment[] {
		const entries = this.#allEntries();
		const { isDeleted, deletedMsg } = this.#deletedContext();
		const returnedComments: RefusedComment[] = [];
		const deletedComments: RefusedComment[] = [];
		for (const entry of entries) {
			if (entry.kind !== "command") continue;
			if (entry.state === "returned") {
				const item = entry.data as UnsavedItem;
				if ("command" in item) {
					returnedComments.push(this.#commentFromEntry(entry.id, item.command, item.quote, item.code ?? "invalid_operation", entry.reason ?? "Refused"));
				} else if ("refused" in item && item.refused.comment) {
					returnedComments.push({ ...item.refused.comment, id: entry.id, message: entry.reason ?? item.refused.message });
				}
			} else if (isDeleted && entry.state === "pending") {
				const item = entry.data as UnsavedItem;
				if ("command" in item) {
					deletedComments.push(this.#commentFromEntry(entry.id, item.command, item.quote, "deleted", deletedMsg));
				}
			}
		}
		return [...returnedComments, ...deletedComments];
	}

	#computeLostTexts(): LostText[] {
		const lost: LostText[] = [];
		for (const entry of this.#allEntries()) {
			if (entry.kind !== "lost" || entry.state !== "returned") continue;
			if (entry.words.trim()) lost.push({ id: entry.id, text: entry.words });
		}
		for (const pending of this.#pendingLost.values()) {
			if (pending.words.trim()) lost.push({ id: pending.id, text: pending.words });
		}
		return lost;
	}

	// ------------------------------------------------------------------ connection

	#later(name: string, ms: number, run: () => void): void {
		if (this.#timers.has(name) || this.#closed) return;
		this.#timers.set(
			name,
			setTimeout(() => {
				this.#timers.delete(name);
				run();
			}, ms),
		);
	}
	#cancel(name: string): void {
		clearTimeout(this.#timers.get(name));
		this.#timers.delete(name);
	}

	#connect(): void {
		this.#cancel("reconnect");
		this.#lastHeard = Date.now();
		const live: LiveConnection = this.#options.remote.connect(this.id, {
			onOpen: () => {
				if (this.#live !== live) return;
				const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
				this.#send({ t: "hello", wire: WIRE_VERSION, vector: toBase64(Y.encodeStateVector(this.doc)), clientId: this.doc.clientID, ...(timeZone && { timeZone }) });
			},
			onMessage: (data) => {
				if (this.#live !== live) return;
				this.#lastHeard = Date.now();
				if (typeof data === "string") this.#receive(JSON.parse(data) as ServerMessage);
				else this.#receiveFrame(data);
			},
			onClose: (code, reason) => {
				if (this.#live === live) this.#disconnected(code, reason);
			},
		});
		this.#live = live;
		this.#heartbeat();
	}

	#heartbeat(): void {
		this.#cancel("ping");
		this.#later("ping", PING_MS, () => {
			const live = this.#live;
			if (!live) return;
			if (Date.now() - this.#lastHeard > SILENCE_MS) {
				this.#drop("no answer");
				return;
			}
			if (this.#ready) live.send(PING);
			this.#heartbeat();
		});
	}

	/** Gives up a connection that does not say itself that it is dead. */
	#drop(reason: string): void {
		this.#live?.close();
		this.#disconnected(1006, reason);
	}

	/** Runs while sent edits wait for their confirmation; counts from the oldest unanswered entry (Rule 6). */
	#expectAnswer(): void {
		this.#later("confirm", CHECK_MS, () => {
			const sent = this.#pendingEntries().filter((entry) => this.#sent.has(entry.id));
			if (!this.#ready || sent.length === 0) return;
			let oldestAt = Number.POSITIVE_INFINITY;
			let bytes = 0;
			for (const entry of sent) {
				const info = this.#sent.get(entry.id)!;
				if (info.at < oldestAt) oldestAt = info.at;
				bytes += (updateIn(entry.data)?.update.byteLength ?? 0) + (info.bytes ?? 0);
			}
			const waited = Date.now() - oldestAt;
			if (waited >= CONFIRM_MS + bytes / SLOW_LINE_BYTES_PER_MS) this.#drop("no confirmation");
			else this.#expectAnswer();
		});
	}

	#disconnected(code: number, reason: string): void {
		// What came last would otherwise be on this device only after the next connection.
		if (this.#timers.has("snapshot") && !FINAL_CLOSE_CODES[code]) this.#saveSnapshot();
		this.#live = undefined;
		this.#ready = false;
		this.#cancel("ping");
		this.#cancel("confirm");
		this.#sent.clear();
		const lost = new DocumentError("unavailable", "The connection was lost before the server answered");
		for (const waiting of this.#waiting.values()) waiting.reject(lost);
		this.#waiting.clear();
		this.#table.disconnected();
		this.#pages.disconnected();
		this.#agents.clear();
		removeAwarenessStates(this.awareness, [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID), "remote");
		this.#showPresence();
		if (this.#closed) return;
		const final = FINAL_CLOSE_CODES[code];
		if (final) return this.#reject(new DocumentError(final, reason || "The server closed this document"));
		const offline = globalThis.navigator?.onLine === false;
		this.#setNet({ ...this.#net.get(), state: offline ? "offline" : "reconnecting" });
		const wait = this.#options.reconnectMs ?? backoff;
		this.#later("reconnect", wait(this.#attempt++), () => this.#connect());
	}

	#reject(error: DocumentError): void {
		const live = this.#live;
		this.#live = undefined;
		this.#ready = false;
		live?.close();
		this.#cancel("ping");
		this.#cancel("confirm");
		this.#cancel("reconnect");
		this.#sent.clear();
		for (const waiting of [...this.#waiting.values(), ...this.#flushers.splice(0)]) waiting.reject(error);
		this.#waiting.clear();
		this.#setNet({ state: "rejected", error });
		this.#table.rejected(error);
		this.#pages.disconnected();
		if (error.code === "deleted" && !this.#options.background) {
			this.#project();
			// This device may forget them below, so what is written into an open page after this is stored with all it continues.
			for (const entry of this.#keptPageEntries()) this.#pages.released((entry.data as { page: RowPageItem }).page.rowId);
			// Edits that were never sent stay on this device until the owner discards them.
			this.#keepLocally(this.#options.local.markDeleted(this.id).then(() => this.#options.onLocal?.()));
		}
	}

	#send(message: ClientMessage): void {
		this.#live?.send(JSON.stringify(message));
	}

	#receive(message: ServerMessage): void {
		switch (message.t) {
			case "hello":
				this.openedWithCards ??=
					!!message.hasOpenProposals || message.threads.some((t) => t.status === "open") || message.changes.some((c) => c.status === "pending");
				this.#table.hello(message);
				this.#serverThreads = message.threads;
				this.#serverChanges = message.changes;
				this.#entries.set([]);
				this.batches.set(message.batches);
				this.#agents = new Map(message.agents.map((a) => [a.entry.clientId, a]));
				this.#setSummary(message.summary);
				this.#project();
				this.#showPresence();
				return;
			case "ack":
			case "nack":
				return this.#answered(message);
			case "event": {
				const { event } = message;
				if (event.type === "summary") this.#setSummary(event.summary);
				else if (event.type === "thread") {
					const { id, thread } = event;
					const known = this.#serverThreads.some((t) => t.id === id);
					if (!thread) this.#serverThreads = this.#serverThreads.filter((t) => t.id !== id);
					else this.#serverThreads = known ? this.#serverThreads.map((t) => (t.id === id ? thread : t)) : [...this.#serverThreads, thread];
					this.#project();
				} else if (event.type === "change") {
					const { change } = event;
					const known = this.#serverChanges.some((c) => c.id === change.id);
					this.#serverChanges = known ? this.#serverChanges.map((c) => (c.id === change.id ? change : c)) : [...this.#serverChanges, change];
					this.#project();
				} else if (event.type === "batch") {
					const { batch } = event;
					this.batches.set([...this.batches.get().filter((b) => b.id !== batch.id), batch]);
				}
				return;
			}
			case "agent":
				this.#agents.set(message.agent.entry.clientId, message.agent);
				return this.#showPresence();
			case "who":
				return this.#sendAwareness();
			case "gone":
				return removeAwarenessStates(this.awareness, [message.clientId], "remote");
			case "table.schema":
			case "table.revision":
			case "table.rows":
			case "table.lost":
			case "table.patch":
			case "table.waiting":
			case "table.row":
			case "table.anchors":
				return this.#table.receive(message);
			case "row.opened":
			case "row.gone":
				return this.#pages.receive(message);
			default:
				return; // `pong`, and messages of a newer server
		}
	}

	#withTitle(summary: DocumentSummary): DocumentSummary {
		const renamed = this.#renamed;
		return renamed && summary.updatedAt < renamed.updatedAt ? { ...summary, title: renamed.title } : summary;
	}
	#setSummary(received: DocumentSummary): void {
		const summary = this.#withTitle(received);
		// Somebody else renamed it: the copy on this device must learn that too.
		if (this.#ready && summary.title !== this.summary.get()?.title) this.#later("snapshot", SNAPSHOT_MS, () => this.#saveSnapshot());
		this.summary.set(summary);
		this.#options.onSummary?.(summary);
		// The document of a table never changes, so nothing else would save the summary for opening it offline.
		if (summary.type === "table") this.#later("snapshot", SNAPSHOT_MS, () => this.#saveSnapshot());
	}
	/** This client renamed the document. */
	renamed(summary: DocumentSummary): void {
		this.#renamed = summary;
		if (this.summary.get()) this.summary.set(summary);
	}

	#receiveFrame(data: Uint8Array): void {
		const frame = decodeFrame(data);
		if (frame.kind === FRAME_AWARENESS) return applyAwarenessUpdate(this.awareness, frame.payload, "remote");
		if (frame.page !== undefined) return this.#pages.receiveFrame(frame);
		if (frame.kind === FRAME_PROPOSAL && frame.changeId) {
			const list = this.#entries.get().slice();
			const index = list.findIndex((entry) => entry.edit.id === frame.changeId);
			if (frame.payload.length) {
				const entry = decodeProposal(frame.payload);
				if (index === -1) list.push(entry);
				else list[index] = entry;
			} else if (index !== -1) list.splice(index, 1);
			this.#entries.set(list);
			return;
		}
		if (frame.kind !== FRAME_UPDATE) return;
		const origin: RemoteOrigin = { kind: "remote", ...(frame.changeId && { changeId: frame.changeId }) };
		Y.applyUpdate(this.doc, frame.payload, origin);
		if (!this.#ready) {
			// The first frame after hello completes the content.
			this.#ready = true;
			this.#attempt = 0;
			this.#setNet({ state: "live" });
			if (this.#closed) return;
			// At once: an edit made from now on has a title and a base on this device.
			this.#saveSnapshot();
			this.#sendUnsaved();
			if (this.#options.background && this.#table.supported.get() !== true && this.#pendingEntries().some((e) => isOfTable(e.data))) {
				this.#reject(new DocumentError("unavailable", "This server does not serve tables"));
				return;
			}
			this.#table.connected();
		}
	}

	// ------------------------------------------------------------------ delivery

	#keepLocally(write: Promise<void>): void {
		const done = write.catch(() => {}).finally(() => this.#writes.delete(done));
		this.#writes.add(done);
	}

	/** `sent` is false for text of a page that is kept for a deleted document. `replaces`: old entry removed in the same write. `explicitId`: entry id chosen by caller (e.g. OpenField.commit). */
	#enqueue(item: UnsavedItem, before?: UnsavedItem, sent = true, replaces?: string, explicitId?: string): void {
		const { state, error } = this.#net.get();
		const isRejected = state === "rejected";
		// Written text has no other place on this device. A comment is not taken any more, and its place is nothing without it.
		if (isRejected && !("page" in item || ("update" in item && !item.place))) return;
		const isGone = isRejected && error?.code === "deleted" && "update" in item;
		if (isGone && !this.#isWhole) {
			// This device can have forgotten what the update continues.
			this.#isWhole = true;
			this.#seen = [Y.encodeStateAsUpdate(this.doc)];
		}
		const keyOf = (of: UnsavedItem) => ("table" in of ? of.table.changeId : `${this.#tag}:${++this.#counter}`);
		const first = before ? { key: keyOf(before), item: before } : undefined;
		const entry = { key: explicitId ?? keyOf(item), item };
		this.#store(entry, first, replaces);
		if (isGone) this.#markDeleted();
		if (sent && this.#ready) this.#sendUnsaved();
	}

	/** After something was stored for a deleted document: it was forgotten if nothing else waited. */
	#markDeleted(): void {
		this.#keepLocally(this.#options.local.markDeleted(this.id, { summary: this.summary.get() }).then(() => this.#options.onLocal?.()));
	}

	#store({ key, item }: { key: string; item: UnsavedItem }, before?: { key: string; item: UnsavedItem }, replaces?: string): void {
		const hasUpdate = "update" in item || (before !== undefined && "update" in before.item);
		if (hasUpdate && this.#seen.length > 0) {
			const large = this.#seen.reduce((sum, update) => sum + update.byteLength, 0) > SEEN_BYTES;
			// Where storing fails, a snapshot for each key pressed would not help: the next one is due soon.
			if (large && this.#ready) {
				if (this.connection.get().persistedLocally) this.#saveSnapshot();
			} else {
				const updates = this.#seen;
				this.#seen = [];
				const seenKey = `${before?.key ?? key}:seen`;
				const write = this.#holder.write({
					put: [
						entryForItem(seenKey, { update: Y.mergeUpdates(updates) }, { state: "confirmed", theirs: true }),
						...(before ? [entryForItem(before.key, before.item)] : []),
						entryForItem(key, item),
					],
					...(replaces !== undefined && { remove: [{ id: replaces, into: key }] }),
				});
				write.catch(() => {
					if (this.#holder.get(seenKey) === undefined) this.#seen.unshift(...updates);
				});
				return this.#keepLocally(write);
			}
		}
		const entries = [
			...(before ? [entryForItem(before.key, before.item)] : []),
			entryForItem(key, item),
		];
		const write = this.#holder.write({
			put: entries,
			...(replaces !== undefined && { remove: [{ id: replaces, into: key }] }),
		});
		// Only re-send base on the next edit if the entry was actually dropped from the holder (not merely retrying on full/slow storage).
		if ("page" in item) write.catch(() => {
			if (this.#holder.get(key) === undefined) this.#pages.released(item.page.rowId);
		});
		this.#keepLocally(write);
	}

	/** Takes back an edit of a table that was not sent. */
	#forgetEdit(changeId: string): void {
		const entry = this.#holder.get(changeId);
		if (!entry || entry.state !== "pending") throw new Error(`table change ${changeId} is not unsaved`);
		this.#sent.delete(changeId);
		this.#keepLocally(this.#holder.letGo([changeId], { because: "undone" }));
	}

	/** The server refused an update of the page (nonexistent/purged page or size limit). Recorded as `returned` under its own id. */
	#refusePage(rowId: RowId, error: DocumentError, updateExisting = false): void {
		const pending = this.#pendingEntries().filter(({ data }) => isPageData(data, rowId));
		const existing = this.#allEntries().find((e) => e.kind === "page" && e.state === "returned" && isPageData(e.data as UnsavedItem, rowId));
		if (pending.length === 0 && !updateExisting) return;
		// Rule 3: an already-returned entry cannot be re-put as returned; mint a new id and move the old entry into it in one write.
		const id = existing ? `${this.#tag}:${++this.#counter}` : (pending[0]?.id ?? `${this.#tag}:${++this.#counter}`);
		const text = this.#pageText(rowId);
		const existingTitle = existing && "page" in (existing.data as UnsavedItem) ? (existing.data as { page: RowPageItem }).page.title : undefined;
		const title = this.#titleOnDevice(rowId) ?? this.#table.titleOf(rowId) ?? existingTitle;
		const otherKeys = this.#allEntries()
			.filter((e) => e.kind === "page" && e.id !== id && isPageData(e.data as UnsavedItem, rowId))
			.map((e) => e.id);
		for (const p of pending) this.#sent.delete(p.id);
		this.#pagesDue.delete(rowId);
		this.#keepLocally(
			this.#holder.write({
				put: [
					{
						id,
						kind: "page",
						state: "returned",
						words: text,
						reason: error.message,
						data: { page: { rowId, update: new Uint8Array([0, 0]), ...(title !== undefined && { title }), text } },
					},
				],
				remove: otherKeys.map((k) => ({ id: k, into: id })),
			}),
		);
	}
	#pageText(rowId: RowId): string {
		const live = this.#pages.openDocText(rowId);
		if (live !== undefined) return live;
		const doc = new Y.Doc();
		try {
			for (const { item } of this.#pageEntriesOnDevice(rowId)) {
				for (const update of [item.page.base, item.page.update]) if (update) Y.applyUpdate(doc, update);
			}
			return isComplete(doc) ? pageDocText(doc) : "";
		} finally {
			doc.destroy();
		}
	}
	discardLostText(id: string): void {
		for (const [container, pending] of this.#pendingLost) {
			if (pending.id === id) {
				this.#pendingLost.delete(container);
				this.#notifyViews();
				return;
			}
		}
		this.#discard([id]);
	}
	/** The owner lets go of something that is listed. */
	#discard(keys: string[]): void {
		const { local, onLocal } = this.#options;
		const { error } = this.#net.get();
		for (const id of keys) this.#sent.delete(id);
		const returnedKeys: string[] = [];
		const pendingToDiscard: string[] = [];
		const openKeys: string[] = [];
		for (const id of keys) {
			const state = this.#holder.get(id)?.state;
			if (state === "returned") returnedKeys.push(id);
			else if (state === "pending") pendingToDiscard.push(id);
			else if (state === "open") openKeys.push(id);
		}
		const removed = Promise.all([
			...returnedKeys.map((id) => this.#holder.claimReturned(id, "removed")),
			...(pendingToDiscard.length > 0 ? [this.#holder.letGo(pendingToDiscard, { because: "discarded" })] : []),
			...(openKeys.length > 0 ? [this.#holder.letGo(openKeys, { because: "cancelled" })] : []),
		]).then(() => undefined);
		const isEmpty = () => [this.#refusedEdits, this.refusedComments, this.lostTexts].every((listed) => listed.get().length === 0);
		const isTable = this.table !== undefined;
		const waitingHere = editsOnlyHere(this.#pendingEntries(), false);
		// Text that was typed into the document itself is not listed, and stays with it.
		const isLast = error?.code === "deleted" && isEmpty() && (isTable || waitingHere === 0);
		this.#keepLocally(removed);
		if (!isLast) return;
		const forget = async () => {
			await removed;
			// Another tab can have more, and a page that is still open here.
			const entries = this.#holder.entries.get();
			if (editsOnlyHere(entries, isTable) === 0 && this.#holder.otherCount.get() === 0 && isEmpty()) {
				// Only the places of comments are left. The document itself stays while the owner keeps something else of it.
				const pending = this.#pendingEntries().map((entry) => entry.id);
				if (pending.length > 0) {
					for (const id of pending) this.#sent.delete(id);
					await this.#holder.letGo(pending, { because: "discarded" });
				}
				await local.markDeleted(this.id);
			}
			onLocal?.();
		};
		this.#keepLocally(forget());
	}
	#commentFromEntry(id: string, command: DocumentCommand, storedQuote: string | undefined, code: DocumentError["code"], message: string): RefusedComment {
		const kind = command.type === "thread.create" ? "new" : command.type === "thread.reply" ? "reply" : command.type === "message.edit" ? "edit" : "other";
		const quote = storedQuote ?? ("anchor" in command ? nameOf(command.anchor) : "threadId" in command ? this.#quotes.get(command.threadId) : undefined);
		return { id, kind, text: "text" in command ? command.text : "", ...("messageId" in command && { messageId: command.messageId }), ...(quote && { quote }), code, message };
	}
	discardRefusedComment(id: string): void {
		this.#discard([id]);
	}
	/** Stores a refused table edit: transitions an existing pending entry in-place (`giveBack`), or puts a pre-send refusal as `returned`. */
	#putReturnedTable(edit: RefusedEdit): void {
		this.#sent.delete(edit.changeId);
		if (this.#holder.get(edit.changeId)?.state === "pending") {
			this.#keepLocally(this.#holder.giveBack([edit.changeId], edit.message));
			return;
		}
		this.#keepLocally(
			this.#holder.put({
				id: edit.changeId,
				kind: "table",
				state: "returned",
				words: edit.paste?.text ?? "",
				reason: edit.message,
				data: { refused: edit },
			}),
		);
	}
	#titleOnDevice(rowId: RowId): string | undefined {
		return this.#pageEntriesOnDevice(rowId).findLast(({ item }) => item.page.title !== undefined)?.item.page.title;
	}
	/**
	 * The page goes from this device when nothing waits for it, but not after each key pressed: the next one would have to store it whole
	 * again.
	 */
	#pageConfirmed(rowId: RowId, keys: readonly string[]): void {
		this.#keepLocally(this.#holder.confirm(keys));
		const waits = this.#pendingEntries().some(({ data }) => isPageData(data, rowId));
		if (!waits && this.#pagesDue.has(rowId)) return this.#dropPages([rowId]);
		this.#later("pages", SNAPSHOT_MS, () => this.#dropPages());
	}
	#dropPages(rowIds: Iterable<RowId> = new Set(this.#keptPageEntries().map((e) => (e.data as { page: RowPageItem }).page.rowId))): void {
		const keys: string[] = [];
		for (const rowId of rowIds) {
			if (this.#pendingEntries().some(({ data }) => isPageData(data, rowId))) {
				this.#pagesDue.add(rowId);
				continue;
			}
			keys.push(...this.#keptPageEntries().filter((e) => isPageData(e.data as UnsavedItem, rowId)).map((e) => e.id));
			this.#pagesDue.delete(rowId);
			this.#pages.released(rowId);
		}
		if (keys.length > 0 && this.#holder.ended.get() === undefined) {
			this.#keepLocally(this.#holder.letGo(keys, { because: "contained in the snapshot" }));
		}
	}

	/** Sends what was not sent on this connection, in order. Neighbouring edits travel as one. */
	#sendUnsaved(): void {
		if (!this.#ready || !this.#holderReady || !this.#holder.checkPlace()) return;
		// A server without tables would ignore their edits; the rest must not wait for them.
		const tables = this.#table.supported.get() === true;
		if (tables) this.#refuseUnsendable();
		const pending = this.#pendingEntries();
		const todo = pending.filter((entry) => !this.#sent.has(entry.id) && (tables || !isOfTable(entry.data)));
		if (todo.length === 0) return tables ? this.#pages.flush() : undefined;
		const sentAt = Date.now();
		for (let i = 0; i < todo.length; ) {
			const first = todo[i]!;
			const content = updateIn(first.data);
			const page = content?.rowId === undefined ? undefined : this.#pages.numberFor(content.rowId);
			if (page === "wait") break;
			const n = ++this.#counter;
			if ("table" in first.data) {
				const tableItem = first.data.table;
				const isClaimedRange = "ops" in tableItem && tableItem.ops.some(isRangeEdit) && !this.#table.overlay.find(tableItem.changeId);
				const message = isClaimedRange
					? ({ t: "table.edit", n, changeId: tableItem.changeId, ops: tableItem.ops } as const)
					: this.#table.outgoing(tableItem, n);
				if (message === "wait") break;
				const text = JSON.stringify(message);
				this.#sent.set(first.id, { n, bytes: text.length, at: sentAt });
				this.#holder.markSent([first.id]);
				this.#live?.send(text);
				i++;
				continue;
			}
			this.#sent.set(first.id, { n, at: sentAt });
			this.#holder.markSent([first.id]);
			i++;
			if ("command" in first.data) {
				this.#send({ t: "command", n, id: first.id, command: first.data.command });
				continue;
			}
			const { update, rowId } = content!;
			const updates = [update];
			let bytes = update.byteLength;
			for (let entry = todo[i]; entry; entry = todo[++i]) {
				const next = updateIn(entry.data);
				if (!next || next.rowId !== rowId || bytes + next.update.byteLength > MERGED_UPDATE_BYTES) break;
				this.#sent.set(entry.id, { n, at: sentAt });
				this.#holder.markSent([entry.id]);
				updates.push(next.update);
				bytes += next.update.byteLength;
			}
			const payload = updates.length === 1 ? update : Y.mergeUpdates(updates);
			this.#live?.send(encodeFrame(page === undefined ? { kind: FRAME_UPDATE, n, payload } : rowUpdateFrame(n, page, payload)));
		}
		if (tables && todo.every((entry) => this.#sent.has(entry.id))) this.#pages.flush();
		this.#expectAnswer();
	}

	/** As if the server had refused them. */
	#refuseUnsendable(): void {
		const next = () => {
			for (const entry of this.#pendingEntries()) {
				const error = !this.#sent.has(entry.id) && "table" in entry.data && this.#table.unsendable(entry.data.table);
				if (error) return { entry, error };
			}
			return undefined;
		};
		// Found anew each time: who hears of a refusal can edit, and this sends.
		for (let found = this.#table.checksExpected.get() && this.#table.copiesPages.get() ? undefined : next(); found && !this.#closed; found = next()) {
			const n = ++this.#counter;
			this.#sent.set(found.entry.id, { n, at: Date.now() });
			this.#answered({ t: "nack", n, ...toWireError(found.error) });
		}
	}

	#answered(message: Extract<ServerMessage, { t: "ack" | "nack" }>): void {
		const waiting = this.#waiting.get(message.n);
		if (waiting) {
			this.#waiting.delete(message.n);
			if (message.t === "ack") waiting.resolve(message.result);
			else waiting.reject(fromWireError(message));
			return;
		}
		const done = this.#pendingEntries().filter((entry) => this.#sent.get(entry.id)?.n === message.n);
		if (done.length === 0) {
			if (message.t === "nack") {
				const error = fromWireError(message);
				if (!this.#pages.nacked(message.n, error)) this.#table.nacked(message.n, error);
				this.#sendUnsaved();
			}
			return;
		}
		if (message.t === "nack" && done.some(({ data }) => "update" in data)) {
			// The local content now differs from the server's for good. It stays here for an export, and stays unsaved.
			return this.#reject(fromWireError(message));
		}
		const [first] = done;
		if (message.t === "nack" && first && "page" in first.data) {
			this.#pages.refused(first.data.page.rowId, fromWireError(message));
			return this.#sendUnsaved();
		}
		for (const entry of done) this.#sent.delete(entry.id);
		const error = message.t === "nack" ? fromWireError(message) : undefined;
		if (first && "table" in first.data && this.#table.willRepeat(first.data.table.changeId, error)) {
			if (this.#closed) return;
			return this.#table.settled(first.data.table.changeId, undefined, error);
		}
		const keys = done.map((entry) => entry.id);
		const unheard = first && "table" in first.data
			? this.#table.unheard(first.data.table, message.t === "ack" ? message.result : undefined, error)
			: undefined;
		const heard = error && first && "command" in first.data ? this.#commentFromEntry(first.id, first.data.command, first.data.quote, error.code, error.message) : undefined;
		// One without words can only be told of.
		const refused = heard && heard.kind !== "other" ? heard : undefined;
		// Refusals transition the entry itself to `returned` under its own id via giveBack.
		if (unheard) {
			this.#keepLocally(this.#holder.giveBack([first!.id], unheard.message));
		} else if (refused && first && "command" in first.data) {
			this.#keepLocally(
				this.#holder.giveBack([first.id], error!.message, {
					data: {
						command: first.data.command,
						...(refused.quote && { quote: refused.quote }),
						code: error!.code,
					},
				}),
			);
		} else if (first && "page" in first.data) {
			this.#pageConfirmed(first.data.page.rowId, keys);
		} else if (message.t === "nack") {
			if (keys.length > 0) this.#keepLocally(this.#holder.letGo(keys, { because: "refused without words" }));
		} else if (done.some(({ data }) => isOfTable(data))) {
			if (keys.length > 0) this.#keepLocally(this.#holder.letGo(keys, { because: "kept by the server" }));
		} else {
			for (const entry of done) {
				if ("update" in entry.data) observeConfirmedClocks(this.#confirmedClocks, entry.data.update);
			}
			if (keys.length > 0) this.#keepLocally(this.#holder.confirm(keys));
			this.#later("snapshot", SNAPSHOT_MS, () => this.#saveSnapshot());
		}
		const edit = done.map(({ data }) => data).find((item): item is { table: TableItem } => "table" in item);
		if (edit) {
			// The one who made the edit is told; it is no trouble of the connection.
			if (this.#closed) return;
			if (this.#table.overlay.find(edit.table.changeId)) {
				return this.#table.settled(edit.table.changeId, message.t === "ack" ? message.result : undefined, error);
			}
			return;
		}
		// A refused comment is listed until it is discarded, so it is no trouble of the connection.
		if (error && !refused) this.#setNet({ ...this.#net.get(), error });
		if (this.#closed) return;
		if (first && "page" in first.data) {
			const pageUpdates = done.flatMap(({ data }) => ("page" in data ? [data.page.update] : []));
			this.#pages.answered(first.data.page.rowId, pageUpdates);
			return this.#sendUnsaved();
		}
	}

	#call(command: DocumentCommand): Promise<JsonValue | undefined> {
		return this.#ask((n) => ({ t: "command", n, command }));
	}
	#ask(message: (n: number) => ClientMessage): Promise<JsonValue | undefined> {
		if (!this.#ready) return Promise.reject(this.#net.get().error ?? new DocumentError("unavailable", "This needs a connection to the server"));
		const n = ++this.#counter;
		return new Promise((resolve, reject) => {
			this.#waiting.set(n, { resolve, reject });
			this.#send(message(n));
		});
	}

	#saveSnapshot(): Promise<void> | undefined {
		const summary = this.summary.get();
		if (!this.#ready || !summary) return undefined;
		this.#cancel("snapshot");
		const confirmed = this.#confirmedKeys();
		const seen = this.#seen;
		this.#seen = [];
		const snapshot = {
			state: rewriteUpdatePastWiped(this.doc, Y.encodeStateAsUpdate(this.doc), this.#wipedClocks),
			summary,
			threads: this.#serverThreads,
		};
		const holder = this.#holder;
		const write = this.#options.local.saveSnapshot(this.id, snapshot, confirmed, holder);
		write.then(
			() => {
				if (!this.#closed && (holder !== this.#holder || holder.ended.get() !== undefined) && this.#confirmedKeys().length > 0) {
					this.#later("snapshot", SNAPSHOT_MS, () => this.#saveSnapshot());
				}
			},
			() => {
				this.#seen.unshift(...seen);
				if (!this.#closed && (confirmed.length > 0 || seen.length > 0)) {
					this.#later("snapshot", SNAPSHOT_MS, () => this.#saveSnapshot());
				}
			},
		);
		this.#keepLocally(write);
		return write;
	}

	// ------------------------------------------------------------------ what the UI sees

	// Server records are immutable. An anchor can also move independently,
	// so reuse the view only while both the record and its anchors match.
	#threadViews = new WeakMap<Thread, Thread>();
	#changeViews = new WeakMap<AgentChange, AgentChange>();

	#project(): void {
		const anchors = anchorsOf(this.doc);
		let threads = this.#serverThreads;
		const { state, error } = this.#net.get();
		// Those that wait for a deleted document are listed by themselves (`refusedComments`), and not a second time in their threads.
		if (state !== "rejected" || error?.code !== "deleted") {
			for (const { data } of this.#pendingEntries()) {
				if ("command" in data) threads = overlay(threads, data.command, Date.now());
			}
		}
		const visible = threads.map((thread) => {
			const anchor = anchors.get(`thread:${thread.id}`) ?? thread.anchor;
			this.#quotes.set(thread.id, nameOf(anchor));
			const previous = this.#threadViews.get(thread);
			if (previous && previous.anchor === anchor) return previous;
			const view = { ...thread, anchor };
			this.#threadViews.set(thread, view);
			return view;
		});
		if (!sameItems(visible, this.threads.get())) this.threads.set(visible);
		const changes = this.#serverChanges.map((change) => {
			const places = change.anchors.map((anchor, i) => anchors.get(`change:${change.id}:${i}`) ?? anchor);
			const previous = this.#changeViews.get(change);
			if (previous && sameItems(previous.anchors, places)) return previous;
			const view = { ...change, anchors: places };
			this.#changeViews.set(change, view);
			return view;
		});
		if (!sameItems(changes, this.changes.get())) this.changes.set(changes);
	}

	#sendAwareness(): void {
		if (!this.#ready || this.#options.background || !this.awareness.getLocalState()) return;
		this.#live?.send(encodeFrame({ kind: FRAME_AWARENESS, n: 0, payload: encodeAwarenessUpdate(this.awareness, [this.doc.clientID]) }));
	}

	#showPresence(): void {
		const entries = peersOf(this.awareness);
		const now = Date.now();
		let nextExpiry = Number.POSITIVE_INFINITY;
		for (const [id, { entry, until }] of this.#agents) {
			if (until <= now) this.#agents.delete(id);
			else {
				entries.push(entry);
				nextExpiry = Math.min(nextExpiry, until);
			}
		}
		this.#cancel("agents");
		if (Number.isFinite(nextExpiry)) this.#later("agents", nextExpiry - now + 50, () => this.#showPresence());
		if (JSON.stringify(entries) !== JSON.stringify(this.presence.get())) this.presence.set(entries);
	}

	// ------------------------------------------------------------------ comments

	#comment(command: DocumentCommand, write?: { id?: string; replaces?: string }): void {
		const { state, error } = this.connection.get();
		if (state === "rejected") throw error ?? new DocumentError("unavailable", "This document is closed");
		this.#enqueue({ command }, undefined, true, write?.replaces, write?.id);
		this.#project();
	}
	createThread(anchor: DocAnchor, text: string, ids?: { threadId?: string; messageId?: string; id?: string; replaces?: string }): Thread {
		if (!text.trim()) throw new DocumentError("invalid_request", "A comment must not be empty");
		const { state, error } = this.#net.get();
		if (state === "rejected") throw error ?? new DocumentError("unavailable", "This document is closed");
		const threadId = ids?.threadId ?? newId("thr");
		const messageId = ids?.messageId ?? newId("msg");
		this.#pendingPlace = undefined;
		this.doc.transact(() => anchorsOf(this.doc).set(`thread:${threadId}`, anchor), PLACE);
		const place = this.#pendingPlace;
		this.#pendingPlace = undefined;
		this.#enqueue(
			{ command: { type: "thread.create", threadId, messageId, anchor, text } },
			place ? { update: place, place: true } : undefined,
			true,
			ids?.replaces,
			ids?.id,
		);
		this.#project();
		return this.threads.get().find((t) => t.id === threadId)!;
	}
	reply(threadId: string, text: string, messageId = newId("msg"), write?: { id?: string; replaces?: string }): void {
		if (!text.trim()) throw new DocumentError("invalid_request", "A comment must not be empty");
		this.#comment({ type: "thread.reply", threadId, messageId, text }, write);
	}
	editMessage(threadId: string, messageId: string, text: string, write?: { id?: string; replaces?: string }): void {
		this.#comment({ type: "message.edit", threadId, messageId, text }, write);
	}
	deleteThread(threadId: string): void {
		this.#comment({ type: "thread.delete", threadId });
	}
	resolve(threadId: string): void {
		this.#comment({ type: "thread.resolve", threadId });
	}
	reopen(threadId: string): void {
		this.#comment({ type: "thread.reopen", threadId });
	}
	async sendThreads(input: { threadIds: string[]; to: AgentRef; note?: string }): Promise<CommentBatch> {
		const batch = (await this.#call({ type: "batch.create", batchId: newId("bat"), ...input })) as unknown as CommentBatch;
		return this.#announce(batch);
	}
	announce(batchId: string): Promise<CommentBatch> {
		const batch = this.batches.get().find((b) => b.id === batchId);
		if (!batch) return Promise.reject(new DocumentError("not_found", "This batch of comments does not exist"));
		return this.#announce(batch);
	}
	async #announce(batch: CommentBatch): Promise<CommentBatch> {
		// Cloud targets are delivered by DocumentDO only; clients never announce or ACK them.
		if (batch.to.conversationId || batch.to.botId) return batch;
		const summary = this.summary.get();
		if (!summary) throw new DocumentError("unavailable", "The document is not loaded yet");
		let reached: boolean;
		try {
			reached = await this.#options.remote.announce(summary, batch, batch.to);
		} catch (error) {
			// The batch is stored; the caller sees `delivery: "stored"` and can announce it again.
			this.#setNet({ ...this.#net.get(), error: error instanceof DocumentError ? error : new DocumentError("unavailable", String(error)) });
			return batch;
		}
		if (!reached) return batch;
		return (await this.#call({ type: "batch.announced", batchId: batch.id })) as unknown as CommentBatch;
	}

	keepChange(changeId: string, placeKey?: string): void {
		this.#comment({ type: "change.keep", changeId, ...(placeKey && { placeKey }) });
	}
	async revertChange(changeId: string, placeKey?: string): Promise<RevertResult> {
		try {
			const { kept } = (await this.#call({ type: "change.revert", changeId, ...(placeKey && { placeKey }) })) as unknown as Extract<RevertResult, { ok: true }>;
			return { ok: true, ...(kept && { kept }) };
		} catch (error) {
			if (!(error instanceof DocumentError)) throw error;
			if (error.code === "history_expired") return { ok: false, reason: "expired", detail: error.message };
			if (error.code !== "conflict") throw error;
			const { conflicts } = error.details;
			return { ok: false, reason: "conflict", detail: error.message, ...(conflicts !== undefined && { current: conflicts }) };
		}
	}
	async undoRevertChange(changeId: string, placeKey?: string): Promise<RevertResult> {
		try {
			await this.#call({ type: "change.undoRevert", changeId, ...(placeKey && { placeKey }) });
			return { ok: true };
		} catch (error) {
			if (!(error instanceof DocumentError)) throw error;
			if (error.code === "history_expired") return { ok: false, reason: "expired", detail: error.message };
			if (error.code !== "conflict") throw error;
			const { conflicts } = error.details;
			return { ok: false, reason: "conflict", detail: error.message, ...(conflicts !== undefined && { current: conflicts }) };
		}
	}

	// ------------------------------------------------------------------ versions

	listVersions(cursor?: string, limit?: number): Promise<{ items: DocumentVersion[]; next?: string; fallen?: FallenText[] }> {
		return this.#options.remote.listVersions(this.id, cursor, limit);
	}
	async createVersion(name: string): Promise<DocumentVersion> {
		return (await this.#call({ type: "version.create", versionId: newId("ver"), name })) as unknown as DocumentVersion;
	}
	async nameVersion(versionId: string, name: string | null): Promise<DocumentVersion> {
		return (await this.#call({ type: "version.name", versionId, name })) as unknown as DocumentVersion;
	}
	async openVersion(versionId: string): Promise<DocumentSession> {
		const summary = this.summary.get();
		if (!summary) throw new DocumentError("unavailable", "The document is not loaded yet");
		const { remote } = this.#options;
		if (summary.type !== "table") return createVersionSession(remote, summary, { state: await remote.versionState(this.id, versionId) });
		const version = await this.#table.openVersion(versionId, refuseChange);
		return createVersionSession(remote, summary, { ...version, over: this.connection });
	}
	async restoreVersion(versionId: string): Promise<DocumentVersion> {
		return (await this.#call({ type: "version.restore", versionId, newVersionId: newId("ver") })) as unknown as DocumentVersion;
	}

	async stored(): Promise<void> {
		this.#flushPendingLost();
		await Promise.all(this.#writes);
		if (!this.connection.get().persistedLocally) await this.flush();
	}
	flush(): Promise<void> {
		const { state, error } = this.#net.get();
		if (this.#pendingEntries().length === 0) return Promise.resolve();
		if (this.#closed || state === "rejected") return Promise.reject(error ?? new DocumentError("unavailable", "The document was closed"));
		return new Promise((resolve, reject) => this.#flushers.push({ resolve: () => resolve(), reject }));
	}

	discardUnsaved(): void {
		this.#sent.clear();
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
		this.#keepLocally(this.#outbox.removeAll(this.#address));
		this.#notifyViews();
	}

	#closing: Promise<void> | undefined;

	waitForClose(): Promise<void> {
		return this.#closing ?? Promise.resolve();
	}

	close(): void {
		if (this.#closed) return;
		this.#flushPendingLost();
		// The comments sent in the background are in no other snapshot.
		const closingSnapshot =
			this.#timers.has("snapshot") || this.#options.background || this.#confirmedKeys().length > 0 ? this.#saveSnapshot() : undefined;
		this.#closed = true;
		this.#stopWiped();
		for (const stop of this.#holderStops.splice(0)) stop();
		globalThis.removeEventListener?.("online", this.#wake);
		globalThis.removeEventListener?.("offline", this.#lostNetwork);
		globalThis.removeEventListener?.("pagehide", this.#onPageHide);
		globalThis.removeEventListener?.("pageshow", this.#onPageShow);
		const doc = (globalThis as { document?: { removeEventListener?(t: string, f: () => void): void } }).document;
		doc?.removeEventListener?.("visibilitychange", this.#onVisibilityChange);
		doc?.removeEventListener?.("freeze", this.#onFreeze);
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
		const closed = new DocumentError("unavailable", "The document was closed");
		for (const waiting of [...this.#waiting.values(), ...this.#flushers.splice(0)]) waiting.reject(closed);
		this.#waiting.clear();
		this.#table.close(closed);
		this.#pages.close();
		this.#dropPages();
		const holder = this.#holder;
		if (closingSnapshot) holder.stopWatching();
		this.#closing = closingSnapshot
			? closingSnapshot.then(
					() => holder.close(),
					() => holder.close(),
				)
			: holder.close();
		const live = this.#live;
		this.#live = undefined;
		live?.close();
		this.assets.release();
		this.awareness.destroy();
		this.doc.destroy();
		this.#options.onClosed?.();
	}
}

