/**
 * What every authority keeps beside the content: comments, batches, the changes of agents, versions, and the summary.
 * Content and its history belong to the class that extends this: a Yjs document in `DocumentAuthority`, an engine for tables.
 */
import { actorKey, isTimeZone, OWNER, requireAgent, requireAnchor, requireId, requireText, requireTitle } from "./authority-checks.ts";
import type { DocumentCommand } from "./commands.ts";
import { pendingEditChars, requireEdits, sizeOfEdits } from "./edit-pairs.ts";
import { byteLength, newId } from "./encoding.ts";
import type { ApplyResult } from "./module.ts";
import type { DocumentStorage } from "./storage.ts";
import { placeOfAnchor, rangeIdsOfAnchor, rangeOfAnchor, type TableRangeIds } from "./table.ts";
import {
	type AgentChange,
	type AgentRef,
	type AgentWrites,
	type AnchorResolution,
	type Author,
	type CommentBatch,
	type DirectPlace,
	type DocAnchor,
	DocumentError,
	type DocumentSummary,
	type DocumentVersion,
	type EditPair,
	type FallenText,
	type JsonValue,
	DOCUMENT_LIMITS as LIMITS,
	type RevertKept,
	supportsReview,
	isCloudBatchTarget,
	type Thread,
	type ThreadMessage,
} from "./types.ts";
import { announcementText } from "./remote.ts";
import { cleanVersionSummary, selectVersionsToDrop } from "./version-retention.ts";

export * from "./version-retention.ts";

const VERSION_INTERVAL_MS = 10 * 60_000;
/** While somebody types, listeners hear about the new time of the last edit at most this often. */
const SUMMARY_INTERVAL_MS = 5_000;
const MAX_OUTPUT_CHARS = 64 * 1024;
/** Raise it when stored documents need another cleanup, see `tidyOnce`. */
const TIDIED = 1;
/** Comment commands that carry an outbox entry id and execute at most once (Rule 6). */
const IDEMPOTENT_COMMENT_COMMANDS = new Set([
	"thread.create",
	"thread.reply",
	"message.edit",
	"thread.delete",
	"thread.resolve",
	"thread.reopen",
]);

export interface AuthorityMeta {
	id: string;
	type: string;
	schemaVersion: number;
	title: string;
	createdAt: number;
	updatedAt: number;
	lastEditor?: Author;
	lastAgent?: AgentRef;
	agentWrites?: AgentWrites;
	/** Grows with every change of the content. The class that owns the content counts it. */
	seq: number;
	/** Only of a Yjs document: the stored base has everything up to here. */
	baseSeq: number;
	/** Who edited since the last version, and who edited last ("owner" or a turn). */
	pendingAuthors: Author[];
	lastActor?: string;
	/** The newest recorded change, so a version made right after it can carry its summary. */
	lastChange?: { seq: number; summary: string };
	/** The newest version, kept here because every edit needs it. */
	lastVersion: { seq: number; at: number };
	pendingChanges: number;
	/** Size of the `edits` of all pending changes. Documents stored before this field are counted when they are loaded. */
	pendingEditChars: number;
	/** The calendar of the owner, as a browser said it last. */
	timeZone?: string;
	/** The last cleanup of what older builds left behind. */
	tidied?: number;
}
export type StoredChange = AgentChange & {
	seq: number;
	output: string;
	/** Internal-only: log seq of the revert update, kept while the revert can still be undone. */
	revertedSeq?: number;
	/** Internal-only: per-place log seqs of individual place reverts, keyed by `DirectPlace.key`. Empty when all were undone: the update of `seq` alone is no longer what the change wrote. */
	revertedPlaceSeqs?: Record<string, number>;
	/** Internal-only: edits preserved while `revertedSeq` can be undone. */
	revertedEdits?: EditPair[];
	/** Internal-only: anchors preserved while `revertedSeq` can be undone. */
	revertedAnchors?: DocAnchor[];
	/** Internal-only: places preserved while a whole-change or last-place revert can be undone. */
	revertedPlaces?: DirectPlace[];
};
export interface NewVersion {
	id: string;
	kind: DocumentVersion["kind"];
	name?: string;
	summary?: string;
	createdAt: number;
	/** Who edited since the version before. */
	authors: Author[];
}

/** What every client hears of, whatever the type. */
export type SharedEvent =
	| { type: "summary"; summary: DocumentSummary }
	| { type: "thread"; id: string; thread: Thread | null }
	| { type: "change"; change: AgentChange }
	| { type: "batch"; batch: CommentBatch };

export interface SharedAuthorityOptions<E> {
	storage: DocumentStorage;
	/** The newest `schemaVersion` this build can read. */
	schemaVersion: number;
	now: () => number;
	emit: (event: SharedEvent | E) => void;
}

/** All of it stands in `place`, since every reader prints that, also one of an older version. Names are quoted, as data of the document. */
function rangeForAgent(anchor: DocAnchor, now: AnchorResolution, ids: AgentRangeIds | undefined): string | undefined {
	const range = rangeOfAnchor(anchor);
	if (range === undefined) return undefined;
	const first = `first ${placeOfAnchor(anchor)?.kind ?? "place"}`;
	if (ids) {
		const { rows, columns, deletedRows, deletedColumns } = ids;
		const part = (what: string, there: string[] | undefined) => (!there ? `all ${what}` : there.length > 0 ? `${what} ${there.join(" ")}` : `no ${what} that are left`);
		const gone = [...(deletedRows ? [`rows ${deletedRows.join(" ")}`] : []), ...(deletedColumns ? [`columns ${deletedColumns.join(" ")}`] : [])];
		return [
			`a range of a table: ${JSON.stringify(range)}.`,
			`By id it is on ${part("rows", rows)}, and ${part("columns", columns)}.`,
			...(gone.length > 0 ? [`Deleted since: ${gone.join(", and ")}.`] : []),
			"Use these ids. The names and row numbers before them are from when the comment was written, and a sort, a filter, or an edit since then makes them wrong.",
			now.state === "attached"
				? `The address and the present text are those of the ${first} only, now ${JSON.stringify(now.label)}`
				: `The ${first} is deleted, so there is no address`,
		].join(" ");
	}
	return [
		`a range of a table: ${JSON.stringify(range)}.`,
		"These names and numbers are from when the comment was written, in the view named there: a sort, a filter, or an edit since then makes the row numbers wrong. They are only approximate, so do not use them to find rows.",
		"Identify the rows by the quoted values or by what the owner wrote, and ask the owner when that is not clear.",
		now.state === "attached"
			? `The comment is attached to the ${first} only, now ${JSON.stringify(now.label)}; the address and the present text are those of this one, not of the range`
			: `Only the ${first}, to which the comment was attached, is known to be gone; the others may still be there`,
	].join(" ");
}

/** The ids of a range as tools and scripts take them. Without `rows` it is on all rows, without `columns` on all columns. */
export interface AgentRangeIds {
	/** Those that are still there. */
	rows?: string[];
	columns?: string[];
	/** The others of the range. Absent when there are none. */
	deletedRows?: string[];
	deletedColumns?: string[];
}
export interface AgentThreadView {
	id: string;
	status: Thread["status"];
	place: string;
	address?: string;
	detached: boolean;
	quote: string;
	/** The comment is on more than this place: `place` says on what, `address` and `current` are only the first of it. */
	range?: true;
	/** Absent when only `place` says, and only roughly, what the range is: in older comments and those on many rows. */
	rangeIds?: AgentRangeIds;
	current?: string;
	messages: { author: string; text: string; unread?: boolean }[];
}
export interface AgentCommentsView {
	threads: AgentThreadView[];
	batch?: { id: string; note?: string; alreadyRead: boolean };
}

/** `seq` is the place in the history, for content that keeps its versions in records. It is not told to clients. */
export type StoredVersion = DocumentVersion & { seq?: number };

const stored = (value: unknown) => value as JsonValue;
const NO_PROTECTED_VERSIONS: ReadonlySet<string> = new Set();
function publicVersion({ seq: _seq, ...version }: StoredVersion): DocumentVersion {
	return version;
}
/**
 * That a comment command was carried out. Without its answer, which has the whole thread and would keep the words of a deleted comment.
 * Never deleted: one that is sent again much later must not bring a deleted comment back.
 */
const receipt = (at: number): JsonValue => ({ result: null, at });
function withoutEdits(change: StoredChange): StoredChange {
	const { edits: _edits, ...rest } = change;
	return rest;
}

/** The record of a new document. The caller stores it together with the first content and version. */
export function newMeta(
	{ storage, schemaVersion, now }: Pick<SharedAuthorityOptions<never>, "storage" | "schemaVersion" | "now">,
	input: { id: string; type: string; title: string; author?: Author },
): AuthorityMeta & { lastEditor: Author } {
	if (storage.getRecord("meta", "meta")) throw new Error("the document exists already");
	const title = requireTitle(input.title);
	const author: Author = input.author?.kind === "agent" ? { kind: "agent", agent: requireAgent(input.author.agent) } : OWNER;
	const at = now();
	return {
		id: input.id,
		type: input.type,
		schemaVersion,
		title,
		createdAt: at,
		updatedAt: at,
		lastEditor: author,
		...(author.kind === "agent" && { lastAgent: author.agent }),
		seq: 0,
		baseSeq: 0,
		pendingAuthors: [],
		lastVersion: { seq: 0, at },
		pendingChanges: 0,
		pendingEditChars: 0,
		tidied: TIDIED,
	};
}

/** `E`: events that only this kind of content has. */
export abstract class SharedAuthority<E> {
	protected readonly storage: DocumentStorage;
	protected readonly now: () => number;
	/** Stored at the end of every step. */
	protected meta: AuthorityMeta;
	/** Events of the present step. */
	protected queue: (SharedEvent | E)[] = [];
	readonly #emit: (event: SharedEvent | E) => void;
	readonly #schemaVersion: number;
	#openThreads: number | undefined;
	#openProposals: number | undefined;
	/** A proposal was added, revised, or removed in the present step. */
	#proposalsChanged = false;
	#summarySentAt = 0;
	/** A change may have been settled since `forgetSettledChanges` counted them. */
	protected settledUncounted = true;
	/** The change that the present step takes back or brings back. */
	#inHand: string | undefined;

	constructor(options: SharedAuthorityOptions<E>) {
		this.storage = options.storage;
		this.now = options.now;
		this.#emit = options.emit;
		this.#schemaVersion = options.schemaVersion;
		this.meta = this.#loadMeta();
	}

	// ------------------------------------------------------------------ what the content does

	/** A step failed and was rolled back: read the content from storage again. */
	protected abstract reloadContent(): void;
	protected abstract resolve(anchor: DocAnchor): AnchorResolution;
	/** Those of the ids that are deleted. Only tables have ranges. */
	protected deletedOf(_range: TableRangeIds): { rowIds: ReadonlySet<string>; columnIds: ReadonlySet<string> } {
		return { rowIds: new Set(), columnIds: new Set() };
	}
	/** Checks whether the change (or one place of it) can be undone, and throws if not. */
	protected abstract prepareRevert(change: StoredChange, placeKey?: string): () => RevertKept | { kept?: RevertKept; revertedSeq?: number } | void;
	/** Undoes a recent revert, returning the new log seq of the re-applied change or place. */
	protected prepareUndoRevert(_change: StoredChange, _placeKey?: string): () => number {
		throw new DocumentError("history_expired", "This revert can no longer be undone on its own.");
	}
	/** The same for writing the content of an old version. */
	protected abstract prepareRestore(versionId: string): () => void;
	/** Oldest first. */
	protected abstract versions(): StoredVersion[];
	/** Keeps the present content as a version. */
	protected abstract recordVersion(version: NewVersion): StoredVersion;
	protected abstract renameVersion(version: StoredVersion, name: string | null): DocumentVersion;
	protected abstract dropVersions(ids: string[]): void;
	/** Version ids that the revert log or undo chain still needs; never thinned or evicted. */
	protected protectedVersionIds(): ReadonlySet<string> {
		return NO_PROTECTED_VERSIONS;
	}
	/** Bytes of automatic snapshots kept before the oldest unprotected ones go. Undefined: only age thins them. */
	protected retentionByteBudget(): number | undefined {
		return undefined;
	}

	/** Where the anchor `key` (`thread:<id>`, `change:<id>:<n>`) is now, for content that moves its anchors. */
	protected presentAnchor(_key: string, anchor: DocAnchor): DocAnchor {
		return anchor;
	}
	/** Called inside the step, before the record is stored. */
	protected threadAdded(_thread: Thread): void {}
	protected threadDeleted(_threadId: string): void {}
	protected changeAdded(_change: StoredChange): void {}
	/** Called after the record says so. */
	protected changeSettled(_change: StoredChange): void {}
	/** Called after the record is deleted. */
	protected changeForgotten(_id: string): void {}
	/** No place of the change waits for a decision any more, and none can be taken back alone. */
	protected placesDecided(_id: string): void {}

	// ------------------------------------------------------------------ steps

	#loadMeta(): AuthorityMeta {
		const meta = this.storage.getRecord("meta", "meta") as AuthorityMeta | undefined;
		if (!meta) throw new DocumentError("not_found", "The document does not exist");
		if (meta.schemaVersion > this.#schemaVersion) {
			throw new DocumentError("unavailable", "This document was written by a newer version of Pika");
		}
		meta.pendingEditChars ??= pendingEditChars(this.storedChanges());
		return meta;
	}

	/**
	 * Cleans up once what older builds left in the storage. `clean` is the part of the content. Call it at the end of the constructor of the
	 * content, which nobody listens to yet: it tells no events.
	 */
	protected tidyOnce(clean: () => void): void {
		if ((this.meta.tidied ?? 0) >= TIDIED) return;
		this.storage.transaction(() => {
			const at = this.now();
			for (const id of this.storage.recordIds("cmd")) this.storage.putRecord("cmd", id, receipt(at));
			clean();
			this.storage.putRecord("meta", "meta", stored({ ...this.meta, tidied: TIDIED }));
		});
		this.meta.tidied = TIDIED;
	}

	/**
	 * Runs one step that is stored entirely or not at all. After a failure the state in memory is read again,
	 * and listeners hear only of what was stored.
	 */
	protected step<T>(run: () => T): T {
		this.queue = [];
		this.#proposalsChanged = false;
		let result: T;
		try {
			result = this.storage.transaction(() => {
				const value = run();
				// Last, because an edit that accepts a proposal tells its summary before the proposal is gone.
				if (this.#proposalsChanged) this.#tellSummary();
				this.storage.putRecord("meta", "meta", stored(this.meta));
				return value;
			});
		} catch (error) {
			this.queue = [];
			this.#openThreads = undefined;
			this.#openProposals = undefined;
			this.settledUncounted = true;
			this.meta = this.#loadMeta();
			this.reloadContent();
			throw error;
		}
		const events = this.queue;
		this.queue = [];
		for (const event of events) this.#emit(event);
		return result;
	}

	/** The content changed: updates the summary. Call it once per change, after its own event is in the queue. */
	protected edited(author: Author, at: number): void {
		const newEditor = !this.meta.lastEditor || actorKey(this.meta.lastEditor) !== actorKey(author);
		this.meta.updatedAt = at;
		this.meta.lastEditor = author;
		if (!this.meta.pendingAuthors.some((a) => actorKey(a) === actorKey(author))) this.meta.pendingAuthors.push(author);
		if (newEditor || at - this.#summarySentAt >= SUMMARY_INTERVAL_MS) {
			this.#summarySentAt = at;
			this.#tellSummary();
		}
	}
	/** Call it for every event of the `ProposalStore`: the step then ends with a summary that has the new count. */
	protected proposalsChanged(): void {
		this.#openProposals = undefined;
		this.#proposalsChanged = true;
	}
	#tellSummary(): void {
		this.queue.push({ type: "summary", summary: this.summary() });
	}

	// ------------------------------------------------------------------ the calendar of the owner

	/** IANA name. Undefined until a browser said it. */
	get ownerZone(): string | undefined {
		return this.meta.timeZone;
	}
	/** One that this runtime does not know is not kept: agents would be refused because of it. */
	setOwnerZone(timeZone: unknown): void {
		if (!isTimeZone(timeZone) || timeZone === this.meta.timeZone) return;
		this.step(() => {
			this.meta.timeZone = timeZone;
		});
	}

	// ------------------------------------------------------------------ reading

	protected canReview() {
		return supportsReview(this.meta.type) && this.meta.type !== "table";
	}
	summary(): DocumentSummary {
		const { id, type, title, createdAt, updatedAt, lastEditor, lastAgent } = this.meta;
		return {
			id,
			type,
			title,
			createdAt,
			updatedAt,
			...(this.canReview() && { agentWrites: this.meta.agentWrites ?? "direct" }),
			...(lastEditor && { lastEditor }),
			...(lastAgent && { lastAgent }),
			openThreads: (this.#openThreads ??= this.#threads().filter((t) => t.status === "open").length),
			openProposals: (this.#openProposals ??= this.storage.listRecords("proposal-open").length),
		};
	}
	#threads(): Thread[] {
		return this.storage.listRecords("thread") as unknown as Thread[];
	}
	threads(): Thread[] {
		return this.#threads().map((t) => this.#withAnchor(t));
	}
	#withAnchor(thread: Thread): Thread {
		return { ...thread, anchor: this.presentAnchor(`thread:${thread.id}`, thread.anchor) };
	}
	#publicChange(change: StoredChange): AgentChange {
		const {
			seq: _seq,
			output: _output,
			revertedSeq: _rSeq,
			revertedPlaceSeqs: _rPlacesSeq,
			revertedEdits: _rEdits,
			revertedAnchors: _rAnchors,
			revertedPlaces: _rPlaces,
			...rest
		} = change;
		return { ...rest, anchors: rest.anchors.map((anchor, i) => this.presentAnchor(`change:${change.id}:${i}`, anchor)) };
	}
	protected storedChanges(): StoredChange[] {
		return this.storage.listRecords("change") as unknown as StoredChange[];
	}
	changes(): AgentChange[] {
		return this.storedChanges().map((c) => this.#publicChange(c));
	}
	batches(): CommentBatch[] {
		return this.storage.listRecords("batch") as unknown as CommentBatch[];
	}
	fallen(): FallenText[] {
		return (this.storage.listRecords("fallen") as unknown as (FallenText & { _group?: string; _tail?: string })[])
			.map(({ _group: _, _tail: _t, ...rest }) => rest)
			.sort((a, b) => b.at - a.at);
	}
	protected clearDeletedFallenTails(isDeleted: (tail: string) => boolean): void {
		type StoredFallen = FallenText & { _group?: string; _tail?: string };
		for (const item of this.storage.listRecords("fallen") as unknown as StoredFallen[]) {
			if (!item._tail || !isDeleted(item._tail)) continue;
			const { _tail: _, ...rest } = item;
			this.storage.putRecord("fallen", item.id, stored(rest));
		}
	}
	protected recordFallen(entry: {
		text: string;
		origin?: string;
		tail: string;
		place?: string;
		deletedBy?: Author;
		at: number;
		changeId?: string;
		groupKey?: string;
		existingId?: string;
	}): FallenText {
		const MAX_FALLEN = 200;
		const MAX_CHARS = 64 * 1024;
		const CUT_MARK = "\n… (cut)";
		const clip = (text: string): string => (text.length <= MAX_CHARS ? text : text.slice(0, MAX_CHARS - CUT_MARK.length) + CUT_MARK);
		type StoredFallen = FallenText & { _group?: string; _tail?: string };
		const all = (this.storage.listRecords("fallen") as unknown as StoredFallen[]).sort((a, b) => b.at - a.at);
		const existing =
			(entry.existingId ? all.find((item) => item.id === entry.existingId) : undefined) ??
			(entry.changeId ? all.find((item) => item.changeId === entry.changeId && item.place === entry.place) : undefined) ??
			(entry.groupKey ? all.find((item) => item._group === entry.groupKey) : undefined);
		const continues = existing !== undefined && entry.origin !== undefined && entry.origin === existing._tail;
		const nextText = existing
			? existing.text.endsWith(CUT_MARK)
				? existing.text
				: clip(`${existing.text}${continues ? "" : "\n"}${entry.text}`)
			: clip(entry.text);
		const storedFallen: StoredFallen = existing
			? { ...existing, text: nextText, at: entry.at, _tail: entry.tail }
			: {
					id: newId("fln"),
					text: nextText,
					...(entry.place && { place: entry.place }),
					...(entry.deletedBy && { deletedBy: entry.deletedBy }),
					at: entry.at,
					...(entry.changeId && { changeId: entry.changeId }),
					...(entry.groupKey && { _group: entry.groupKey }),
					_tail: entry.tail,
				};
		this.storage.putRecord("fallen", storedFallen.id, stored(storedFallen));
		if (!existing && all.length >= MAX_FALLEN) {
			for (const old of all.slice(MAX_FALLEN - 1)) this.storage.deleteRecord("fallen", old.id);
		}
		const { _group: _, _tail: _t, ...fallen } = storedFallen;
		if (fallen.changeId) {
			const change = this.storage.getRecord("change", fallen.changeId) as unknown as StoredChange | undefined;
			if (change) {
				const prev = change.fallen ?? [];
				const next = prev.some((item) => item.id === fallen.id) ? prev.map((item) => (item.id === fallen.id ? fallen : item)) : [...prev, fallen];
				this.#putChange({ ...change, fallen: next });
			}
		}
		return fallen;
	}
	listVersions(cursor?: string, limit = 50): { items: DocumentVersion[]; next?: string; fallen?: FallenText[] } {
		const page = Number.isFinite(limit) && limit >= 1 ? Math.trunc(limit) : 50;
		const all = this.versions().toReversed();
		const start = cursor ? all.findIndex((v) => v.id === cursor) + 1 : 0;
		if (cursor && start === 0) throw new DocumentError("invalid_request", "This place in the history no longer exists; read it from the start");
		const items = all.slice(start, start + page).map((version) => publicVersion(version));
		const last = items.at(-1);
		const fallen = !cursor ? this.fallen() : [];
		return { items, ...(last && start + page < all.length && { next: last.id }), ...(fallen.length > 0 && { fallen }) };
	}

	// ------------------------------------------------------------------ changes of agents

	/** The first answer to a call that is repeated. */
	protected answered(changeId: string): { change: AgentChange; output: string } | undefined {
		const existing = this.storage.getRecord("change", changeId) as unknown as StoredChange | undefined;
		return existing && { change: this.#publicChange(existing), output: existing.output };
	}

	/** Lists an edit of an agent as pending. In the step that wrote it, after `meta.seq` counted it. */
	protected recordChange(
		by: { changeId: string; agent: AgentRef; turnId: string; accepted?: true; groupId?: string; places?: DirectPlace[] },
		result: ApplyResult,
	): { change: AgentChange; output: string } {
		const { seq } = this.meta;
		const anchors = result.anchors.slice(0, LIMITS.opsPerEdit).map(requireAnchor);
		const edits = result.edits === undefined ? [] : requireEdits(result.edits, anchors.length);
		const change: StoredChange = {
			id: by.changeId,
			...(by.groupId && { groupId: by.groupId }),
			...(by.places?.length && { places: by.places }),
			author: { kind: "agent", agent: by.agent },
			turnId: by.turnId,
			createdAt: this.now(),
			summary: result.summary.slice(0, 500),
			anchors,
			...(edits.length > 0 && { edits }),
			status: by.accepted ? "kept" : "pending",
			...(by.accepted && { accepted: true }),
			revertible: true,
			seq,
			output: result.output.slice(0, MAX_OUTPUT_CHARS),
		};
		this.meta.lastChange = { seq, summary: cleanVersionSummary(change.summary) ?? "" };
		this.changeAdded(change);
		this.#putChange(change);
		if (by.accepted) {
			return { change: this.#publicChange(change), output: change.output };
		}
		this.meta.pendingEditChars += sizeOfEdits(change);
		this.#keepOldest();
		this.#shedEdits();
		return { change: this.#publicChange(change), output: change.output };
	}

	#putChange(change: StoredChange): void {
		if (change.status !== "pending") this.settledUncounted = true;
		this.storage.putRecord("change", change.id, stored(change));
		this.queue.push({ type: "change", change: this.#publicChange(change) });
	}
	/** The owner wrote over all of a pending change, or not any more. Told only when that is new. */
	protected markReplaced(id: string, isReplaced: boolean): void {
		const change = this.storage.getRecord("change", id) as unknown as StoredChange | undefined;
		if (change?.status !== "pending" || (change.replaced === true) === isReplaced) return;
		const { replaced: _replaced, ...rest } = change;
		this.#putChange(isReplaced ? { ...rest, replaced: true } : rest);
	}
	/** The history that could undo it is gone. */
	protected expireChange(change: StoredChange): void {
		this.#putChange({ ...change, revertible: false });
	}
	/** Old changes that are settled and past undoing are history the versions tell better. Returns the ids of those that went. */
	protected forgetSettledChanges(): string[] {
		if (!this.settledUncounted) return [];
		const settled = this.storedChanges().filter((c) => c.status !== "pending" && c.id !== this.#inHand);
		const old = settled.slice(0, Math.max(0, settled.length - LIMITS.settledChanges)).map((c) => c.id);
		for (const id of old) {
			this.storage.deleteRecord("change", id);
			this.changeForgotten(id);
		}
		this.settledUncounted = false;
		return old;
	}

	#keepOldest(): void {
		if (++this.meta.pendingChanges <= LIMITS.pendingChanges) return;
		const oldest = this.storedChanges().find((c) => c.status === "pending");
		if (oldest) this.#settle(oldest, "kept");
	}
	/** Takes the pairs from the oldest pending changes while all together are too large. Reads the changes only then. */
	#shedEdits(): void {
		if (this.meta.pendingEditChars <= LIMITS.pendingEditChars) return;
		const changes = this.storedChanges();
		// Counted again: a build that does not know the field settles a change without subtracting its pairs.
		let size = pendingEditChars(changes);
		for (const change of changes) {
			if (size <= LIMITS.pendingEditChars) break;
			if (change.status !== "pending" || !change.edits) continue;
			size -= sizeOfEdits(change);
			this.#putChange(withoutEdits(change));
		}
		this.meta.pendingEditChars = size;
	}
	/** A settled change needs no pairs: the history has the whole. */
	#settle(change: StoredChange, status: "kept" | "reverted"): StoredChange {
		if (change.status === "pending") {
			this.meta.pendingChanges--;
			this.meta.pendingEditChars -= sizeOfEdits(change);
		}
		const { replaced: _replaced, ...rest } = withoutEdits(change);
		const settled = { ...rest, status, ...(status === "reverted" && { revertible: false }) };
		this.#putChange(settled);
		this.changeSettled(settled);
		return settled;
	}
	#change(id: string): StoredChange {
		const change = this.storage.getRecord("change", id) as unknown as StoredChange | undefined;
		if (!change) throw new DocumentError("not_found", "This change does not exist");
		return change;
	}
	/** The write in it can make the content forget old changes. This one is stored again afterwards, and needs all that belongs to it. */
	#stepOn<T>(id: string, run: () => T): T {
		this.#inHand = id;
		try {
			return this.step(run);
		} finally {
			this.#inHand = undefined;
		}
	}
	#revert(id: string, placeKey?: string): JsonValue {
		const change = this.#change(id);
		if (placeKey !== undefined) {
			const places = change.places;
			const target = places?.find((p) => p.key === placeKey);
			if (!places || !target) throw new DocumentError("not_found", "This place is no longer part of the change.");
			if (target.status === "reverted") return stored(this.#publicChange(change));
			if (target.status !== "pending") throw DocumentError.conflict("This place was already kept.", []);
			if (!change.revertible) {
				throw new DocumentError("history_expired", "This change can no longer be undone on its own; restore an earlier version instead");
			}
			const savedEdits = change.edits;
			const savedAnchors = change.anchors.map((anchor, i) => this.presentAnchor(`change:${change.id}:${i}`, anchor));
			const write = this.prepareRevert(change, placeKey);
			return this.#stepOn(id, () => {
				this.versionBefore("owner", this.meta.updatedAt);
				const out = write();
				const revertedSeq = out && "revertedSeq" in out ? out.revertedSeq : undefined;
				const nextPlaces: DirectPlace[] = places.map((p) => (p.key === placeKey ? { ...p, status: "reverted" } : p));
				const nextPlaceSeqs = { ...(change.revertedPlaceSeqs ?? {}), ...(revertedSeq !== undefined ? { [placeKey]: revertedSeq } : {}) };
				const anyPending = nextPlaces.some((p) => p.status === "pending");
				if (anyPending) {
					const updated: StoredChange = { ...change, places: nextPlaces, revertedPlaceSeqs: nextPlaceSeqs };
					this.#putChange(updated);
					return stored(this.#publicChange(updated));
				}
				const finalStatus = nextPlaces.some((p) => p.status === "kept") ? "kept" : "reverted";
				const { places: _p, ...withoutPlaces } = change;
				const settled = this.#settle(withoutPlaces, finalStatus);
				const withUndo: StoredChange = {
					...settled,
					revertedPlaceSeqs: nextPlaceSeqs,
					revertedPlaces: nextPlaces,
					...(savedEdits?.length && { revertedEdits: savedEdits }),
					...(savedAnchors.length && { revertedAnchors: savedAnchors }),
				};
				this.storage.putRecord("change", withUndo.id, stored(withUndo));
				return stored(this.#publicChange(withUndo));
			});
		}
		if (change.status === "reverted") return stored(this.#publicChange(change));
		if (!change.revertible) {
			throw new DocumentError("history_expired", "This change can no longer be undone on its own; restore an earlier version instead");
		}
		const savedEdits = change.edits;
		const savedAnchors = change.anchors.map((anchor, i) => this.presentAnchor(`change:${change.id}:${i}`, anchor));
		const savedPlaces = change.places;
		const write = this.prepareRevert(change);
		return this.#stepOn(id, () => {
			this.versionBefore("owner", this.meta.updatedAt);
			const out = write();
			const kept = out && "kept" in out ? out.kept : out && "rows" in out ? out : undefined;
			const revertedSeq = out && "revertedSeq" in out ? out.revertedSeq : undefined;
			const { places: _p, ...withoutPlaces } = change;
			const settled = this.#settle(withoutPlaces, "reverted");
			if (revertedSeq !== undefined) {
				const withUndo: StoredChange = {
					...settled,
					revertedSeq,
					...(savedEdits?.length && { revertedEdits: savedEdits }),
					...(savedAnchors.length && { revertedAnchors: savedAnchors }),
					...(savedPlaces?.length && { revertedPlaces: savedPlaces }),
				};
				this.storage.putRecord("change", withUndo.id, stored(withUndo));
				return stored({ ...this.#publicChange(withUndo), ...(kept && { kept }) });
			}
			if (savedPlaces) this.placesDecided(change.id);
			return stored({ ...this.#publicChange(settled), ...(kept && { kept }) });
		});
	}
	#undoRevert(id: string, placeKey?: string): JsonValue {
		const change = this.#change(id);
		if (placeKey !== undefined) {
			const places = change.places ?? change.revertedPlaces;
			const target = places?.find((p) => p.key === placeKey);
			if (!places || !target) throw new DocumentError("not_found", "This place is no longer part of the change.");
			if (target.status === "pending" && change.status === "pending") return stored(this.#publicChange(change));
			if (target.status !== "reverted" || change.revertedPlaceSeqs?.[placeKey] === undefined) {
				throw new DocumentError("history_expired", "This revert can no longer be undone on its own.");
			}
			const write = this.prepareUndoRevert(change, placeKey);
			return this.#stepOn(id, () => {
				this.versionBefore("owner", this.meta.updatedAt);
				write();
				const nextPlaces: DirectPlace[] = places.map((p) => (p.key === placeKey ? { ...p, status: "pending" } : p));
				const { [placeKey]: _gone, ...restSeqs } = change.revertedPlaceSeqs ?? {};
				const wasSettled = change.status !== "pending";
				const { revertedSeq: _rSeq, revertedEdits, revertedAnchors, revertedPlaces: _rPlaces, ...rest } = change;
				const restored: StoredChange = {
					...rest,
					status: "pending",
					revertible: true,
					places: nextPlaces,
					revertedPlaceSeqs: restSeqs,
					...(wasSettled ? { anchors: revertedAnchors ?? rest.anchors, ...(revertedEdits?.length && { edits: revertedEdits }) } : {}),
				};
				if (wasSettled) {
					this.changeAdded(restored);
					this.meta.pendingEditChars += sizeOfEdits(restored);
				}
				this.#putChange(restored);
				if (wasSettled) {
					this.#keepOldest();
					this.#shedEdits();
				}
				return stored(this.#publicChange(restored));
			});
		}
		if (change.status === "pending") return stored(this.#publicChange(change));
		if (change.status !== "reverted" || change.revertedSeq === undefined) {
			throw new DocumentError("history_expired", "This revert can no longer be undone on its own.");
		}
		const write = this.prepareUndoRevert(change);
		return this.#stepOn(id, () => {
			this.versionBefore("owner", this.meta.updatedAt);
			const newSeq = write();
			const { revertedSeq: _rSeq, revertedEdits, revertedAnchors, revertedPlaces, ...rest } = change;
			const restored: StoredChange = {
				...rest,
				seq: newSeq,
				status: "pending",
				revertible: true,
				anchors: revertedAnchors ?? rest.anchors,
				...(revertedEdits?.length && { edits: revertedEdits }),
				...(revertedPlaces?.length && { places: revertedPlaces }),
			};
			this.changeAdded(restored);
			this.#putChange(restored);
			this.meta.pendingEditChars += sizeOfEdits(restored);
			this.#keepOldest();
			this.#shedEdits();
			return stored(this.#publicChange(restored));
		});
	}

	// ------------------------------------------------------------------ versions

	#changedSinceVersion(): boolean {
		return this.meta.lastVersion.seq < this.meta.seq;
	}
	/** Records a version when somebody else takes over, when an agent starts a turn, and every ten minutes of writing. */
	protected versionBefore(actor: string, at?: number): void {
		const due = this.now() - this.meta.lastVersion.at >= VERSION_INTERVAL_MS;
		if (this.#changedSinceVersion() && (due || this.meta.lastActor !== actor)) this.#putVersion("auto", at !== undefined ? { at } : undefined);
		this.meta.lastActor = actor;
	}
	/** Records an automatic version of the changes made so far, when anything changed since the last version. */
	protected versionNow(actor?: string): void {
		if (actor !== undefined) this.meta.lastActor = actor;
		if (this.#changedSinceVersion()) this.#putVersion("auto", { at: this.meta.updatedAt });
	}

	#requireNameLeft(versions: StoredVersion[]): void {
		if (versions.filter((v) => v.name).length >= LIMITS.namedVersions) {
			throw new DocumentError("too_large", `A document has at most ${LIMITS.namedVersions} named versions; remove a name first`);
		}
	}
	/** Drops the automatic versions that retention and the byte budget let go. */
	#enforceRetention(versions: readonly StoredVersion[] = this.versions(), extraProtected: readonly string[] = []): void {
		if (versions.length === 0) return;
		const protectedIds = new Set(this.protectedVersionIds());
		for (const id of extraProtected) protectedIds.add(id);
		const byteBudget = this.retentionByteBudget();
		const drop = selectVersionsToDrop(versions, {
			now: this.now(),
			protectedIds,
			...(byteBudget !== undefined && { byteBudget }),
		});
		if (drop.length > 0) this.dropVersions(drop);
	}
	#putVersion(kind: DocumentVersion["kind"], options: { id?: string; name?: string; at?: number; protectedVersionIds?: readonly string[] } = {}): DocumentVersion {
		const all = this.versions();
		if (options.name) this.#requireNameLeft(all);
		const now = this.now();
		const floor = all.at(-1)?.createdAt ?? 0;
		const at = options.at;
		const validAt = typeof at === "number" && Number.isFinite(at) && at > 0 && at <= now;
		const createdAt = validAt ? Math.max(at, floor) : Math.max(now, floor);
		const summary = kind === "restore" ? undefined : this.#versionSummary();
		const version = this.recordVersion({
			id: options.id ?? `ver_${this.meta.seq}_${createdAt.toString(36)}`,
			createdAt,
			authors: this.meta.pendingAuthors.length > 0 ? this.meta.pendingAuthors : [OWNER],
			...(options.name && { name: options.name }),
			...(summary !== undefined && { summary }),
			kind,
		});
		this.meta.pendingAuthors = [];
		this.meta.lastVersion = { seq: this.meta.seq, at: now };
		this.#enforceRetention([...all, version], options.protectedVersionIds);
		return publicVersion(version);
	}

	/** The summary of the newest agent change since the version before, if there is one. */
	#versionSummary(): string | undefined {
		const since = this.meta.lastVersion.seq;
		const last = this.meta.lastChange;
		if (last !== undefined) return last.seq > since && last.seq <= this.meta.seq ? cleanVersionSummary(last.summary) : undefined;
		// Documents from before this cache: read their changes once.
		let summary: string | undefined;
		let seq = since;
		for (const change of this.storedChanges()) {
			if (change.seq > seq && change.seq <= this.meta.seq) {
				seq = change.seq;
				summary = change.summary;
			}
		}
		return cleanVersionSummary(summary);
	}

	#restore(versionId: string, newVersionId: string): DocumentVersion {
		const done = this.versions().find((v) => v.id === newVersionId);
		if (done) return done;
		if (!this.versions().some((version) => version.id === versionId)) throw new DocumentError("not_found", "This version does not exist any more");
		const write = this.prepareRestore(versionId);
		const pinned = [versionId];
		return this.step(() => {
			if (this.#changedSinceVersion()) this.#putVersion("auto", { at: this.meta.updatedAt, protectedVersionIds: pinned });
			write();
			this.meta.lastActor = "owner";
			return this.#putVersion("restore", { id: newVersionId, protectedVersionIds: pinned });
		});
	}

	// ------------------------------------------------------------------ comments

	#thread(id: string): Thread {
		const thread = this.storage.getRecord("thread", id) as unknown as Thread | undefined;
		if (!thread) throw new DocumentError("not_found", "This comment does not exist any more");
		return thread;
	}
	#putThread(thread: Thread): void {
		const bytes = byteLength(JSON.stringify(thread));
		if (bytes > LIMITS.threadBytes) throw new DocumentError("too_large", "This thread is full; start a new one", { limit: LIMITS.threadBytes });
		const others = this.#threads().filter((t) => t.id !== thread.id);
		if (bytes + others.reduce((sum, t) => sum + byteLength(JSON.stringify(t)), 0) > LIMITS.allThreadsBytes) {
			throw new DocumentError("too_large", "The comments of this document are full", { limit: LIMITS.allThreadsBytes });
		}
		this.storage.putRecord("thread", thread.id, stored(thread));
		this.#openThreads = undefined;
		this.queue.push({ type: "thread", id: thread.id, thread: this.#withAnchor(thread) }, { type: "summary", summary: this.summary() });
	}
	#addMessage(threadId: string, messageId: string, author: Author, text: string): Thread {
		requireId(messageId);
		requireText(text, "A comment", LIMITS.commentBytes);
		const thread = this.#thread(threadId);
		if (thread.messages.some((m) => m.id === messageId)) return thread;
		if (thread.messages.length >= LIMITS.messagesPerThread) {
			throw new DocumentError("too_large", `A thread has at most ${LIMITS.messagesPerThread} messages`);
		}
		const message: ThreadMessage = { id: messageId, author, text, createdAt: this.now() };
		const next = { ...thread, messages: [...thread.messages, message] };
		this.#putThread(next);
		return next;
	}
	#unsentMessage(thread: Thread, messageId?: string): void {
		const messages = messageId ? thread.messages.filter((m) => m.id === messageId) : thread.messages;
		if (messageId && messages.length === 0) throw new DocumentError("not_found", "This message does not exist");
		if (messages.some((m) => m.author.kind !== "owner" || m.batchId)) {
			throw new DocumentError("forbidden", "Only comments that were not sent yet can be changed or deleted");
		}
	}

	/** Agents may only reply. Everything else in `DocumentCommand` is the owner's. */
	agentReply(input: { agent: AgentRef; threadId: string; messageId: string; text: string }): void {
		const agent = requireAgent(input.agent);
		this.step(() => {
			this.#addMessage(input.threadId, input.messageId, { kind: "agent", agent }, input.text);
			this.meta.lastAgent = agent;
			this.queue.push({ type: "summary", summary: this.summary() });
		});
	}

	/** With `batchId` the comments of that batch, which counts as read afterwards; else the threads with `status`. */
	agentComments(input: { agent: AgentRef; batchId?: string; status?: "open" | "resolved" | "all" }): AgentCommentsView {
		let threads = this.threads();
		let batch: AgentCommentsView["batch"];
		if (input.batchId) {
			const found = this.storage.getRecord("batch", input.batchId) as unknown as CommentBatch | undefined;
			if (!found) throw new DocumentError("not_found", "This batch of comments does not exist");
			threads = threads.filter((t) => found.threadIds.includes(t.id));
			const isReceiver = actorKey({ kind: "agent", agent: input.agent }) === actorKey({ kind: "agent", agent: found.to });
			batch = { id: found.id, ...(found.note && { note: found.note }), alreadyRead: found.readAt !== undefined };
			if (isReceiver && found.readAt === undefined) {
				this.step(() => {
					// Cloud delivery settles only on an admission receipt; a read only records `readAt`.
					if (isCloudBatchTarget(found.to)) this.#putBatch({ ...found, readAt: this.now() });
					else this.#putBatch({ ...found, delivery: "announced", announcedAt: found.announcedAt ?? this.now(), readAt: this.now() });
				});
			}
		} else if (input.status !== "all") threads = threads.filter((t) => t.status === (input.status ?? "open"));
		return {
			...(batch && { batch }),
			threads: this.#agentView(threads, input.batchId),
		};
	}
	#rangeIds(anchor: DocAnchor): AgentRangeIds | undefined {
		const range = rangeIdsOfAnchor(anchor);
		if (!range) return undefined;
		const { rowIds, columnIds } = range;
		const deleted = this.deletedOf(range);
		const [deletedRows, deletedColumns] = [rowIds?.filter((id) => deleted.rowIds.has(id)), columnIds?.filter((id) => deleted.columnIds.has(id))];
		return {
			...(rowIds && { rows: rowIds.filter((id) => !deleted.rowIds.has(id)) }),
			...(columnIds && { columns: columnIds.filter((id) => !deleted.columnIds.has(id)) }),
			...(deletedRows?.length && { deletedRows }),
			...(deletedColumns?.length && { deletedColumns }),
		};
	}
	/** As an agent sees the threads. Messages of `batchId` count as unread. */
	#agentView(threads: Thread[], batchId?: string): AgentThreadView[] {
		return threads
			.map((thread) => {
				const place = this.resolve(thread.anchor);
				const rangeIds = this.#rangeIds(thread.anchor);
				return {
					id: thread.id,
					status: thread.status,
					place: rangeForAgent(thread.anchor, place, rangeIds) ?? (place.state === "attached" ? place.label : thread.anchor.label),
					detached: place.state === "detached",
					...(rangeOfAnchor(thread.anchor) !== undefined && { range: true as const }),
					...(rangeIds && { rangeIds }),
					quote: thread.anchor.quote,
					...(place.state === "attached" && { address: place.address, current: place.excerpt }),
					// Drafts are the owner's own business until they are sent.
					messages: thread.messages
						.filter((m) => m.author.kind === "agent" || m.batchId)
						.map((m) => ({ author: m.author.kind === "owner" ? "owner" : m.author.agent.name, text: m.text, ...(batchId && m.batchId === batchId && { unread: true }) })),
				} satisfies AgentThreadView;
			})
			.filter((t) => t.messages.length > 0);
	}
	/** For a script: the open threads that were sent to this agent. Reads only, so no batch counts as read. */
	scriptComments(agent: AgentRef): AgentThreadView[] {
		const receiver = actorKey({ kind: "agent", agent: requireAgent(agent) });
		const sent = new Set(this.batches().filter((b) => actorKey({ kind: "agent", agent: b.to }) === receiver).map((b) => b.id));
		return this.#agentView(this.threads().filter((t) => t.status === "open" && t.messages.some((m) => m.batchId !== undefined && sent.has(m.batchId))));
	}
	/** The replies of a script, one per thread. Call it inside the `step` that writes its edit: a refused reply then refuses everything. */
	protected scriptReplies({ agent, changeId, replies = [] }: { agent: AgentRef; changeId: string; replies?: { threadId: string; text: string }[] }): void {
		if (!Array.isArray(replies)) throw new DocumentError("invalid_request", "`replies` must be a list");
		if (replies.length > LIMITS.threadsPerBatch) throw new DocumentError("too_large", `One script replies to at most ${LIMITS.threadsPerBatch} threads`);
		if (new Set(replies.map((reply) => reply?.threadId)).size !== replies.length) throw new DocumentError("invalid_request", "Reply once to each thread");
		if (replies.length === 0) return;
		const author: Author = { kind: "agent", agent: requireAgent(agent) };
		for (const [index, { threadId, text }] of replies.entries()) this.#addMessage(threadId, `${changeId}:${index}`, author, text);
		this.meta.lastAgent = author.agent;
		this.queue.push({ type: "summary", summary: this.summary() });
	}

	#putBatch(batch: CommentBatch): CommentBatch {
		this.storage.putRecord("batch", batch.id, stored(batch));
		this.queue.push({ type: "batch", batch });
		return batch;
	}

	#createBatch(command: Extract<DocumentCommand, { type: "batch.create" | "batch.send" }>): CommentBatch {
		const id = requireId(command.batchId);
		const existing = this.storage.getRecord("batch", id) as unknown as CommentBatch | undefined;
		if (existing) return existing;
		const to = requireAgent(command.to);
		if (command.note) requireText(command.note, "The note", LIMITS.commentBytes);
		if (command.threadIds.length === 0 || command.threadIds.length > LIMITS.threadsPerBatch) {
			throw new DocumentError("invalid_request", `A batch has 1 to ${LIMITS.threadsPerBatch} comments`);
		}
		const at = this.now();
		for (const threadId of new Set(command.threadIds)) {
			const thread = this.#thread(threadId);
			const messages = thread.messages.map((m) => (m.author.kind === "owner" && !m.batchId ? { ...m, batchId: id } : m));
			this.#putThread({ ...thread, sentAt: at, messages });
		}
		const batch: CommentBatch = {
			id,
			to,
			...(command.note && { note: command.note }),
			threadIds: [...new Set(command.threadIds)],
			createdAt: at,
			delivery: "stored",
		};
		return this.#putBatch({ ...batch, frozenAnnouncement: announcementText(this.summary(), batch) });
	}

	// ------------------------------------------------------------------ the owner's commands

	execute(command: DocumentCommand, entryId?: string): JsonValue {
		switch (command.type) {
			case "change.revert":
				return this.#revert(command.changeId, command.placeKey);
			case "change.undoRevert":
				return this.#undoRevert(command.changeId, command.placeKey);
			case "version.restore":
				return stored(this.#restore(command.versionId, requireId(command.newVersionId)));
			default:
				return this.step(() => {
					if (entryId !== undefined && IDEMPOTENT_COMMENT_COMMANDS.has(command.type)) {
						// Senders need no more than the `ack` of a repeated one.
						if (this.storage.getRecord("cmd", entryId) !== undefined) return null;
						const result = stored(this.#executeInStep(command) ?? null);
						this.storage.putRecord("cmd", entryId, receipt(this.now()));
						return result;
					}
					return stored(this.#executeInStep(command) ?? null);
				});
		}
	}

	#executeInStep(command: Exclude<DocumentCommand, { type: "change.revert" | "change.undoRevert" | "version.restore" }>): unknown {
		switch (command.type) {
			case "rename":
				if (command.expectedTitle !== undefined && this.meta.title !== command.expectedTitle) {
					throw new DocumentError("conflict", "The title changed while you were editing");
				}
				this.meta.title = requireTitle(command.title);
				this.meta.updatedAt = this.now();
				this.queue.push({ type: "summary", summary: this.summary() });
				return this.summary();
			case "thread.create": {
				const id = requireId(command.threadId);
				if (this.storage.getRecord("thread", id)) return this.#thread(id);
				if (this.#threads().length >= LIMITS.threads) throw new DocumentError("too_large", `A document has at most ${LIMITS.threads} threads`);
				const anchor = requireAnchor(command.anchor);
				requireText(command.text, "A comment", LIMITS.commentBytes);
				const at = this.now();
				const thread: Thread = {
					id,
					anchor,
					status: "open",
					createdAt: at,
					messages: [{ id: requireId(command.messageId), author: OWNER, text: command.text, createdAt: at }],
				};
				this.threadAdded(thread);
				this.#putThread(thread);
				return thread;
			}
			case "thread.reply":
				return this.#addMessage(command.threadId, command.messageId, OWNER, command.text);
			case "thread.delete": {
				if (!this.storage.getRecord("thread", command.threadId)) return null;
				this.#unsentMessage(this.#thread(command.threadId));
				this.storage.deleteRecord("thread", command.threadId);
				this.#openThreads = undefined;
				this.threadDeleted(command.threadId);
				this.queue.push({ type: "thread", id: command.threadId, thread: null }, { type: "summary", summary: this.summary() });
				return null;
			}
			case "thread.resolve":
			case "thread.reopen": {
				const { resolvedAt: _resolvedAt, ...thread } = this.#thread(command.threadId);
				this.#putThread(command.type === "thread.resolve" ? { ...thread, status: "resolved", resolvedAt: this.now() } : { ...thread, status: "open" });
				return null;
			}
			case "message.edit": {
				const thread = this.#thread(command.threadId);
				this.#unsentMessage(thread, command.messageId);
				requireText(command.text, "A comment", LIMITS.commentBytes);
				const messages = thread.messages.map((m) => (m.id === command.messageId ? { ...m, text: command.text, editedAt: this.now() } : m));
				this.#putThread({ ...thread, messages });
				return null;
			}
			case "batch.create":
			case "batch.send":
				return this.#createBatch(command);
			case "batch.announced": {
				const batch = this.storage.getRecord("batch", command.batchId) as unknown as CommentBatch | undefined;
				if (!batch) throw new DocumentError("not_found", "This batch of comments does not exist");
				// Client ACKs settle Node batches only; cloud delivery is settled solely by DocumentDO's admission receipt.
				if (isCloudBatchTarget(batch.to)) return batch;
				return batch.delivery === "announced" ? batch : this.#putBatch({ ...batch, delivery: "announced", announcedAt: this.now() });
			}
			case "change.keep": {
				const change = this.#change(command.changeId);
				if (command.placeKey !== undefined && change.places) {
					if (change.status !== "pending") return null;
					const nextPlaces: DirectPlace[] = change.places.map((p) => (p.key === command.placeKey && p.status === "pending" ? { ...p, status: "kept" } : p));
					if (nextPlaces.some((p) => p.status === "pending")) {
						this.#putChange({ ...change, places: nextPlaces });
					} else {
						const { places: _p, ...withoutPlaces } = change;
						this.#settle(withoutPlaces, "kept");
						this.placesDecided(change.id);
					}
					return null;
				}
				if (change.status === "pending") {
					const { places, ...withoutPlaces } = change;
					this.#settle(withoutPlaces, "kept");
					if (places) this.placesDecided(change.id);
				}
				return null;
			}
			case "version.create": {
				const id = requireId(command.versionId);
				return this.versions().find((v) => v.id === id) ?? this.#putVersion("named", { id, name: requireTitle(command.name) });
			}
			case "version.name": {
				const all = this.versions();
				const version = all.find((v) => v.id === command.versionId);
				if (!version) throw new DocumentError("not_found", "This version does not exist any more");
				const name = command.name === null || command.name === "" ? null : requireTitle(command.name);
				if (name !== null && !version.name) this.#requireNameLeft(all);
				const renamed = this.renameVersion(version, name);
				if (name === null) this.#enforceRetention();
				return renamed;
			}
			default: {
				const unknown: { type: string } = command;
				throw new DocumentError("invalid_request", `Unknown command "${unknown.type}"`);
			}
		}
	}
}
