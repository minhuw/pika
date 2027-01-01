/** The client side of the contract: what the shell and the modes call. Implemented over HTTP/WebSocket and in memory. */
import type { Holder, Outbox } from "@pika/outbox/outbox";
import type { Awareness } from "y-protocols/awareness";
import type * as Y from "yjs";
import type { ProposalEntry } from "./proposals.ts";
import type { SessionAnchors, TableSession } from "./table.ts";
import type {
	AgentChange,
	AgentRef,
	AgentWrites,
	AssetRef,
	CommentBatch,
	DocAnchor,
	DocumentError,
	DocumentFolder,
	DocumentGraph,
	DocumentLinks,
	DocumentMatch,
	DocumentOutputReport,
	DocumentSummary,
	DocumentType,
	DocumentVersion,
	FallenText,
	JsonValue,
	LocalDocument,
	PresenceEntry,
	ProposalDecision,
	ProposalRef,
	LostText,
	RefusedComment,
	RevertKept,
	Store,
	Thread,
} from "./types.ts";

/**
 * Origin of every local edit of a session: `doc.transact(fn, session.localOrigin)`.
 * Remote updates arrive with a `RemoteOrigin`, so `new Y.UndoManager(roots, { trackedOrigins: new Set([session.localOrigin]) })`
 * undoes only what was typed here.
 */
export interface LocalOrigin {
	readonly kind: "local";
}
export interface RemoteOrigin {
	readonly kind: "remote";
	/** Set when the update is one agent change; its record is in `session.changes`. */
	readonly changeId?: string;
}

export interface ConnectionState {
	/** `rejected` is final (deleted, signed out, too large). The document stays readable for an export. */
	state: "connecting" | "live" | "reconnecting" | "offline" | "rejected";
	/** Local edits and commands the server has not confirmed as stored. */
	unsavedUpdates: number;
	/** False when unsaved edits could not be written to this device either: closing the tab would lose them. */
	persistedLocally: boolean;
	/** True when this session has edits (including open fields or returned entries) stored neither on the server nor on this device. */
	atRisk?: boolean;
	error?: DocumentError;
}

export interface DocumentAssets {
	upload(bytes: Uint8Array, mimeType: string): Promise<AssetRef>;
	get(id: string): Promise<{ bytes: Uint8Array; mimeType: string }>;
	/** A `blob:` URL for `<img>` and the like, reused per asset and revoked by `session.close()`. Never navigate to it. */
	url(id: string): Promise<string>;
	/** Copies assets from another document, for pasting across documents. Ids stay the same. */
	copyFrom(documentId: string, ids: string[]): Promise<void>;
}

/** Two slots beside the content: what the last compilation said, and what the last good one made. */
export interface DocumentOutputs {
	/** Agents can read it. */
	report(report: DocumentOutputReport): Promise<void>;
	/** Replaces the stored output. The format belongs to the type. */
	save(bytes: Uint8Array): Promise<void>;
	/** Undefined when there is none. */
	load(): Promise<Uint8Array | undefined>;
}

/**
 * `kept`: always there for a table, with zeros when all was taken back. Absent for other types, from older servers, and when the change was
 * reverted already, also by an earlier try whose answer was lost: the numbers are not stored.
 */
export type RevertResult = { ok: true; kept?: RevertKept } | { ok: false; reason: "conflict" | "expired"; detail: string; current?: JsonValue };

export interface DocumentReview {
	readonly entries: Store<ProposalEntry[]>;
	setMode(mode: AgentWrites): Promise<void>;
	decide(action: "accept" | "reject", items: ProposalRef[]): Promise<ProposalDecision>;
	reopen(item: ProposalRef): Promise<void>;
	/** Read-only, like a past version. The caller owns and closes this session. */
	preview(state: Uint8Array): DocumentSession;
}
export interface DocumentSession {
	/** Open threads, changes or proposals at the first greeting. Reconnects leave this alone. */
	readonly openedWithCards?: boolean;
	readonly review?: DocumentReview;
	readonly id: string;
	/** Undefined until the first answer of the server or of local storage. Mount a mode after that. */
	readonly summary: Store<DocumentSummary | undefined>;
	readonly doc: Y.Doc;
	readonly localOrigin: LocalOrigin;
	/** A mode may write the field `cursor`; the shell writes `user` and `anchor`. */
	readonly awareness: Awareness;
	/** True for a version opened from history. */
	readonly readOnly: boolean;
	readonly connection: Store<ConnectionState>;
	readonly presence: Store<PresenceEntry[]>;
	readonly threads: Store<Thread[]>;
	readonly changes: Store<AgentChange[]>;
	readonly batches: Store<CommentBatch[]>;
	/**
	 * Comments the server refused for good, also after a reload, until they are discarded. When the document was deleted, those that wait
	 * as well: they are no longer among `threads`. A deleted document leaves this device with the last of all that is listed, here and in `table`.
	 */
	readonly refusedComments?: Store<readonly RefusedComment[]>;
	discardRefusedComment?(id: string): void;
	/** Text that went with a part of the document that others deleted, one for each such part, also after a reload, until it is discarded. */
	readonly lostTexts?: Store<readonly LostText[]>;
	discardLostText?(id: string): void;
	/** What waits for the server, counted as `LocalDocument.edits`; undefined where text was typed into the document itself. Refused things are not among it. */
	readonly waitingEdits?: Store<number | undefined>;
	readonly assets: DocumentAssets;
	/** Only for documents of type "table", whose rows are not in `doc`. */
	readonly table?: TableSession;
	/** Set where places are not in `doc`. Without it, `DocumentTypeModule.resolveAnchor` answers for `doc`. */
	readonly anchors?: SessionAnchors;
	/** Absent on a version from history. */
	readonly output?: DocumentOutputs;
	/** The shared local outbox backing this session, absent on read-only versions and local files. */
	readonly outbox?: Outbox;
	readonly holder?: Store<Holder>;

	/** Comment calls take effect locally at once, are kept while offline, and are repeated until the server confirms them. */
	createThread(anchor: DocAnchor, text: string, ids?: { threadId?: string; messageId?: string; id?: string; replaces?: string }): Thread;
	/** With an id of its own (`newId`), a comment that is made a second time is still one comment. */
	reply(threadId: string, text: string, messageId?: string, write?: { id?: string; replaces?: string }): void;
	/** Only the owner's messages that were not sent yet. */
	editMessage(threadId: string, messageId: string, text: string, write?: { id?: string; replaces?: string }): void;
	deleteThread(threadId: string): void;
	resolve(threadId: string): void;
	reopen(threadId: string): void;
	/**
	 * Stores the batch with the document, then announces it to the agent. Rejects if storing failed.
	 * When only the announcement failed, `delivery` is "stored" and `announce(batch.id)` tries again;
	 * the announcement carries the batch id, and an agent that already read the batch is told so.
	 */
	sendThreads(input: { threadIds: string[]; to: AgentRef; note?: string }): Promise<CommentBatch>;
	announce(batchId: string): Promise<CommentBatch>;

	keepChange(changeId: string, placeKey?: string): void;
	/** Undoes one agent change (or one place of it), keeps everything written since, and refuses when both cannot hold. */
	revertChange(changeId: string, placeKey?: string): Promise<RevertResult>;
	/** Undoes a recent `revertChange`, bringing the agent change (or place) back to pending. Absent on local file sessions. */
	undoRevertChange?(changeId: string, placeKey?: string): Promise<RevertResult>;

	/** Newest first. */
	listVersions(cursor?: string, limit?: number): Promise<{ items: DocumentVersion[]; next?: string; fallen?: FallenText[] }>;
	createVersion(name: string): Promise<DocumentVersion>;
	nameVersion(versionId: string, name: string | null): Promise<DocumentVersion>;
	/** A read-only session on the old content, for the mode's normal canvas. Close it after use. */
	openVersion(versionId: string): Promise<DocumentSession>;
	/** Records the present state as a version, then writes the old content as a new edit. Comments stay as they are. */
	restoreVersion(versionId: string): Promise<DocumentVersion>;

	/**
	 * Resolves when a page that ends would not lose what was written until now: it is on this device, or on the server.
	 * Rejects when the session ends before that.
	 */
	stored(): Promise<void>;
	/** Resolves when nothing is unsaved; rejects when the session is rejected or closed. */
	flush(): Promise<void>;
	/** Discards unsaved edits when the owner chooses to close without saving. */
	discardUnsaved?(): void;
	close(): void;
}

export interface DocumentList {
	items: DocumentSummary[];
	next?: string;
	/** The types this server can create. Older servers do not send it: offer no type then that came after the field, such as `table`. */
	types?: string[];
}

export interface DocumentQuery {
	/** Part of the title. */
	query?: string;
	/** Only this folder and those below it. The empty text asks for documents at the root, without those in folders. */
	folder?: string;
	tag?: string;
	cursor?: string;
	limit?: number;
}

export interface DocumentsClient {
	/** The shared local outbox for this account/server, when backed by a local store. */
	readonly outbox?: Outbox;
	list(query?: DocumentQuery): Promise<DocumentList>;
	/**
	 * The documents this device has something of, without asking the server: what can be opened offline, and whose edits still wait.
	 * Waiting edits are sent as soon as the server can be reached, whether or not the document is open.
	 */
	listLocal(): Promise<LocalDocument[]>;
	/** Forgets what this device has of the document, with edits that were never sent, and does not ask the server. For documents marked `deleted`. */
	discardLocal(id: string): Promise<void>;
	/**
	 * Names the documents of which the caller keeps something of its own on this device, such as comments that were not posted. When one
	 * of them was deleted elsewhere, `listLocal` still has it, marked `deleted`, until it is no longer named.
	 */
	keepDeleted?(ids: () => ReadonlySet<string>): void;
	get(id: string): Promise<DocumentSummary>;
	/** `source` is imported content in the primary text format of the type. The same key never creates a second document. */
	create(input: { type: DocumentType; title: string; idempotencyKey: string; source?: string }): Promise<DocumentSummary>;
	rename(id: string, title: string, options?: { expectedTitle?: string }): Promise<DocumentSummary>;
	/**
	 * Deletes the document. Without `discardLocal`, refuses with `conflict` while this device keeps edits or refused
	 * texts that would be forgotten; the caller must first sync them or ask the owner and pass `discardLocal: true`.
	 */
	delete(id: string, options?: { discardLocal?: boolean }): Promise<void>;
	/** Files the document somewhere else; the empty text is the root. */
	setFolder(id: string, folder: string): Promise<{ id: string; folder: string }>;
	listFolders(): Promise<DocumentFolder[]>;
	/** Takes along the folders below. With an empty `to`, what was in the folder moves up to the root. */
	renameFolder(from: string, to: string): Promise<{ updated: number }>;
	/** All documents that `[[title]]` can mean, those that have the title now before those that had it. */
	resolveTitle(title: string): Promise<DocumentMatch[]>;
	/** The links from and to a document. `depth` asks for `neighbors` too. A change shows up a second or two later. */
	links(id: string, options?: { depth?: 1 | 2 }): Promise<DocumentLinks>;
	graph(): Promise<DocumentGraph>;
	/** Called when the list may have changed. */
	subscribeList(listener: () => void): () => void;
	/** Returns at once; the content arrives through the stores. */
	open(id: string): DocumentSession;
}
