/**
 * The one place that decides about a document: it orders edits, checks what agents expect, and keeps comments and history.
 * It is synchronous and knows neither the network nor a database. The Durable Object and the in-memory client both run it.
 */
import * as Y from "yjs";
import { type AuthorityMeta, type NewVersion, newMeta, SharedAuthority, type SharedEvent, type StoredChange } from "./authority-base.ts";
import { actorKey, OWNER, requireAgent, requireId } from "./authority-checks.ts";
import type { DocumentCommand } from "./commands.ts";
import { byteLength } from "./encoding.ts";
import { fallenInUpdate } from "./fell.ts";
import type { AgentOp, ApplyResult, DocumentTypeModule, ReadRequest, ReadResult } from "./module.ts";
import { anchorsOfParts, decidePlaces } from "./placed-draft.ts";
import { checkProposal, forkDocument, proposalIds } from "./proposal-check.ts";
import { ProposalDraft } from "./proposal-draft.ts";
import { proposalParts } from "./proposal-parts.ts";
import { acceptedPlaces, packPlaces, unpackPlaces } from "./proposal-places.ts";
import { type ProposalAnswer, ProposalStore } from "./proposal-store.ts";
import type { ProposalEvent } from "./proposals.ts";
import { restoreContent } from "./restore.ts";
import { cleanVersionSummary } from "./version-retention.ts";
import { revertChange } from "./revert.ts";
import type { DocumentStorage } from "./storage.ts";
import { anchorsOf } from "./text.ts";
import {
	type AgentChange,
	type AgentRef,
	type AnchorResolution,
	type Author,
	type DirectPlace,
	type DocAnchor,
	DocumentError,
	type DocumentOutputReport,
	type DocumentVersion,
	type JsonValue,
	DOCUMENT_LIMITS as LIMITS,
	type ProposalDecision,
	type ProposalRef,
	supportsReview,
	type Thread,
} from "./types.ts";

export * from "./authority-base.ts";
export { actorKey, requireAgent, requireId, requireTitle } from "./authority-checks.ts";
export { anchorsOfParts, decidePlaces, stagePlaces } from "./placed-draft.ts";
export { unpackPlaces } from "./proposal-places.ts";
export { ProposalStore } from "./proposal-store.ts";
export { restoreContent } from "./restore.ts";
export { revertChange } from "./revert.ts";

const COMPACT_ENTRIES = 200;
const COMPACT_BYTES = 1024 * 1024;

type YjsVersion = DocumentVersion & { seq: number };

interface UpdateEvent {
	type: "update";
	bytes: Uint8Array;
	changeId?: string;
	source?: unknown;
}
export type AuthorityEvent = SharedEvent | UpdateEvent | ProposalEvent;

export interface AgentOutputView {
	/** `none`: never compiled. `outdated`: the content changed since. */
	state: "none" | "outdated" | "current";
	report?: DocumentOutputReport;
}

function requireReport(value: unknown): DocumentOutputReport {
	const report = value as DocumentOutputReport;
	const valid =
		typeof report?.revision === "string" && typeof report.ok === "boolean" && typeof report.at === "number" && typeof report.engine === "string" && Array.isArray(report.problems) &&
		report.problems.every((item) => (item?.severity === "error" || item?.severity === "warning") && typeof item.message === "string" && Array.isArray(item.hints) && item.hints.every((hint) => typeof hint === "string") && (item.address === undefined || typeof item.address === "string"));
	if (!valid) throw new DocumentError("invalid_request", "Malformed report");
	if (byteLength(JSON.stringify(report)) > LIMITS.outputReportBytes) throw new DocumentError("too_large", `A report is at most ${LIMITS.outputReportBytes} bytes`, { limit: LIMITS.outputReportBytes });
	return report;
}

export interface AuthorityOptions {
	storage: DocumentStorage;
	module: DocumentTypeModule;
	now: () => number;
	emit: (event: AuthorityEvent) => void;
	/** Total stored bytes of automatic version snapshots before the oldest unprotected ones go. */
	snapshotBytes?: number;
}

const stored = (value: unknown) => value as JsonValue;
/** What takes back each place of a change on its own. */
const PLACES = "change-places:";

type Anchors = ReturnType<typeof anchorsOf>;
function dropAnchorsOf(anchors: Anchors, changeIds: readonly string[]): void {
	const gone = new Set(changeIds);
	// `change:<id>:<n>`, and an id can have a colon itself.
	for (const key of [...anchors.keys()]) if (key.startsWith("change:") && gone.has(key.slice("change:".length, key.lastIndexOf(":")))) anchors.delete(key);
}

/** The authority of the types whose content is a Yjs document. */
export class DocumentAuthority extends SharedAuthority<UpdateEvent | ProposalEvent> {
	readonly #module: DocumentTypeModule;
	readonly #snapshotBytes: number;
	#doc: Y.Doc;
	/** Upper bound of the encoded size: the last exact size plus all updates since. */
	#sizeBound: number;
	#sinceCompaction = { entries: 0, bytes: 0 };
	readonly #fallenByRef = new Map<string, string>();
	/** Owner updates whose structs waited in Yjs `pendingStructs` for an earlier update from another tab/device. */
	readonly #pendingOwnerUpdates: ReturnType<typeof Y.decodeUpdate>[] = [];

	/** Creates the document in empty storage. */
	static create(options: AuthorityOptions, input: { id: string; title: string; source?: string; author?: Author }): DocumentAuthority {
		const { storage, module, now } = options;
		const { id, title, author } = input;
		const meta: AuthorityMeta & { lastEditor: Author } = newMeta(
			{ storage, now, schemaVersion: module.schemaVersion },
			{ id, type: module.type, title, ...(author && { author }) },
		);
		if (input.source !== undefined && byteLength(input.source) > LIMITS.documentBytes) {
			throw new DocumentError("too_large", `The content is larger than ${LIMITS.documentBytes} bytes`, { limit: LIMITS.documentBytes });
		}
		const doc = new Y.Doc();
		doc.transact(() => module.initialize(doc, { title: meta.title, ...(input.source !== undefined && { source: input.source }) }));
		const base = Y.encodeStateAsUpdate(doc);
		doc.destroy();
		if (base.byteLength > LIMITS.documentBytes) {
			throw new DocumentError("too_large", `The document is larger than ${LIMITS.documentBytes} bytes`, { limit: LIMITS.documentBytes });
		}
		storage.transaction(() => {
			storage.putBlob("base", base);
			storage.putRecord("meta", "meta", stored(meta));
			const version: YjsVersion = {
				id: "ver_initial",
				createdAt: meta.createdAt,
				authors: [meta.lastEditor],
				kind: "auto",
				bytes: base.byteLength,
				seq: 0,
			};
			storage.putBlob(`version:${version.id}`, base);
			storage.putRecord("version", version.id, stored(version));
		});
		return new DocumentAuthority(options);
	}

	constructor(options: AuthorityOptions) {
		const { storage, module, now, emit } = options;
		super({ storage, schemaVersion: module.schemaVersion, now, emit });
		this.#module = module;
		this.#snapshotBytes = options.snapshotBytes ?? LIMITS.snapshotBytes;
		[this.#doc, this.#sizeBound] = this.#load();
		this.tidyOnce(() => {
			for (const key of this.storage.blobKeys(PLACES)) {
				const change = this.storage.getRecord("change", key.slice(PLACES.length)) as unknown as StoredChange | undefined;
				if (!change?.places && !change?.revertedPlaces) this.storage.deleteBlob(key);
			}
		});
	}

	#load(): [Y.Doc, number] {
		const base = this.storage.getBlob("base");
		if (!base) throw new DocumentError("not_found", "The document does not exist");
		const doc = new Y.Doc();
		Y.applyUpdate(doc, base);
		this.#sinceCompaction = { entries: 0, bytes: 0 };
		for (const entry of this.storage.readLog(this.meta.baseSeq)) {
			Y.applyUpdate(doc, entry.bytes);
			this.#sinceCompaction.entries++;
			this.#sinceCompaction.bytes += entry.bytes.byteLength;
		}
		return [doc, base.byteLength + this.#sinceCompaction.bytes];
	}
	protected override reloadContent(): void {
		this.#doc.destroy();
		[this.#doc, this.#sizeBound] = this.#load();
	}

	// ------------------------------------------------------------------ reading

	get doc(): Y.Doc {
		return this.#doc;
	}
	encodeState(vector?: Uint8Array): Uint8Array {
		return Y.encodeStateAsUpdate(this.#doc, vector);
	}
	stateVector(): Uint8Array {
		return Y.encodeStateVector(this.#doc);
	}
	versionState(id: string): Uint8Array {
		const bytes = this.storage.getBlob(`version:${id}`);
		if (!bytes) throw new DocumentError("not_found", "This version does not exist any more");
		return bytes;
	}
	get #proposals() {
		return new ProposalStore(this.storage, (event) => {
			this.queue.push(event);
			this.proposalsChanged();
		});
	}
	proposalEntries() {
		return this.#proposals.initial();
	}
	override execute(command: DocumentCommand, entryId?: string): JsonValue {
		switch (command.type) {
			case "agent.writes":
				if (this.meta.type === "table" || !supportsReview(this.meta.type) || (command.mode !== "direct" && command.mode !== "review"))
					throw new DocumentError("invalid_request", "Review is unavailable for this document.");
				return this.step(() => {
					this.meta.agentWrites = command.mode;
					this.queue.push({ type: "summary", summary: this.summary() });
					return command.mode;
				});
			case "proposal.reopen":
				return this.step(() => {
					this.#proposals.reopen(command.item);
					return null;
				});
			case "proposal.accept":
			case "proposal.reject":
				return this.step(() => stored(this.#decide(command.items, command.type === "proposal.accept")));
			default:
				return super.execute(command, entryId);
		}
	}
	#decide(items: ProposalRef[], accept: boolean): ProposalDecision {
		if (!Array.isArray(items) || !items.length || items.length > LIMITS.openProposals)
			throw new DocumentError("invalid_request", "Choose between 1 and " + LIMITS.openProposals + " proposals.");
		const choices = new Map<string, ProposalRef>();
		for (const item of items) {
			const id = requireId(item?.id);
			if (!Number.isSafeInteger(item.revision) || item.revision < 1 || choices.has(id))
				throw new DocumentError("invalid_request", "Name each proposal and the revision you saw once.");
			choices.set(id, item);
		}
		const store = this.#proposals;
		const decision: ProposalDecision = { decided: [], left: [] };
		const settled: ProposalRef[] = [];
		for (const record of store.list().sort((a, b) => a.createdAt - b.createdAt)) {
			const { id, revision, author, turnId, summary, anchors } = record;
			const seen = choices.get(id);
			if (!seen) continue;
			choices.delete(id);
			if (revision !== seen.revision) {
				decision.left.push({ id, why: "The agent updated this proposal. Review it again." });
				continue;
			}
			if (this.#module.reviewPlaces) {
				decidePlaces(
					store,
					store.load(record),
					seen,
					decision,
					this.now(),
					accept
						? (parts, idOf, summaryOf) => {
								const { update, valid, conflicts } = acceptedPlaces(this.#doc, this.#module, parts);
								if (!update) return { valid: [], conflicts };
								this.#requireRoom(update);
								const changeId = idOf(valid.length);
								this.versionBefore(actorKey(author) + ":" + turnId, this.meta.updatedAt);
								this.meta.lastAgent = author.agent;
								this.#append(update, author, { changeId });
								this.recordChange(
									{ changeId, agent: author.agent, turnId, accepted: true },
									{ summary: summaryOf(valid), anchors: anchorsOfParts(valid), output: "" },
								);
								return { valid, conflicts };
							}
						: undefined,
				);
				continue;
			}
			if (!accept) store.reject(record, this.now());
			else {
				const { patch } = store.load(record);
				const check = checkProposal(this.#doc, patch, this.#module);
				if (!check.ok) {
					decision.left.push({ id, why: check.why });
					continue;
				}
				try {
					this.#requireRoom(patch.update);
				} catch (e) {
					if (!(e instanceof DocumentError) || e.code !== "too_large") throw e;
					decision.left.push({ id, why: e.message });
					continue;
				}
				this.versionBefore(actorKey(author) + ":" + turnId, this.meta.updatedAt);
				this.meta.lastAgent = author.agent;
				this.#append(patch.update, author, { changeId: id });
				this.recordChange({ changeId: id, agent: author.agent, turnId, accepted: true }, { summary, anchors, output: "" });
				store.remove(id);
			}
			decision.decided.push(id);
			settled.push({ id, revision });
		}
		store.settled(settled);
		if (accept && decision.decided.length) {
			const forgotten = this.forgetSettledChanges();
			if (forgotten.length > 0) this.#bookkeep((anchors) => dropAnchorsOf(anchors, forgotten));
		}
		for (const id of choices.keys()) decision.left.push({ id, why: "This proposal was decided or combined with another one." });
		return decision;
	}

	agentRead(request: ReadRequest, agent?: AgentRef): ReadResult {
		const query = { ...request, maxBytes: Math.min(request.maxBytes, LIMITS.agentReadBytes) };
		if (
			agent &&
			(this.meta.agentWrites === "review" ||
				request.proposal !== undefined ||
				this.#proposals.list().length ||
				this.#proposals.list("rejected").length)
		) {
			const draft = new ProposalDraft(this.#doc, this.#module, this.#proposals, requireAgent(agent), this.meta.agentWrites === "review");
			try {
				return draft.read(query);
			} finally {
				draft.doc.destroy();
			}
		}
		return this.#module.read(this.#doc, query);
	}
	protected override resolve(anchor: DocAnchor): AnchorResolution {
		return this.#module.resolveAnchor(this.#doc, anchor);
	}

	// ------------------------------------------------------------------ editing

	/** An update from the owner's client. `source` comes back in the event, so that it is not echoed to its sender. */
	applyOwnerUpdate(bytes: Uint8Array, source?: unknown): void {
		if (bytes.byteLength > LIMITS.updateBytes) {
			throw new DocumentError("too_large", `One edit is at most ${LIMITS.updateBytes} bytes`, { limit: LIMITS.updateBytes });
		}
		let decoded: ReturnType<typeof Y.decodeUpdate>;
		try {
			decoded = Y.decodeUpdate(bytes);
		} catch {
			throw new DocumentError("invalid_request", "Malformed update");
		}
		this.#requireRoom(bytes);
		this.step(() => {
			const before = new Map<number, number>();
			for (const struct of decoded.structs) {
				if (struct instanceof Y.Item && !before.has(struct.id.client)) before.set(struct.id.client, Y.getState(this.#doc.store, struct.id.client));
			}
			this.versionBefore("owner", this.meta.updatedAt);
			const seq = this.#append(bytes, OWNER, { source });
			this.#recordFallen(decoded, before, seq);
			if (this.#hasUnintegrated(decoded)) this.#pendingOwnerUpdates.push(decoded);
		});
	}

	#hasUnintegrated(decoded: ReturnType<typeof Y.decodeUpdate>): boolean {
		return decoded.structs.some((s) => s instanceof Y.Item && s.id.clock + s.length > Y.getState(this.#doc.store, s.id.client));
	}

	#recordFallen(decoded: ReturnType<typeof Y.decodeUpdate>, before: Map<number, number>, seq: number): void {
		if (decoded.ds.clients.size > 0) {
			this.clearDeletedFallenTails((tail) => {
				const [c, k] = tail.split(":").map(Number);
				return Y.isDeleted(decoded.ds, Y.createID(c!, k!));
			});
		}
		const runs = fallenInUpdate(this.#doc, decoded, before);
		for (const run of runs) {
			const existingId =
				(run.origin ? this.#fallenByRef.get(run.origin) : undefined) ??
				run.refs.map((id) => this.#fallenByRef.get(`${id.client}:${id.clock}`)).find((id) => id !== undefined);
			if (!existingId && !run.text.trim()) continue;
			let change: StoredChange | undefined;
			let deletedBy: Author | undefined;
			let place: string | undefined;
			let groupKey: string | undefined;
			if (!existingId) {
				let deleter: { seq: number; changeId?: string } | undefined;
				if (run.refs.length > 0) {
					for (const entry of this.storage.readLog(0)) {
						if (entry.seq === seq) continue;
						const { ds } = Y.decodeUpdate(entry.bytes);
						if (ds.clients.size > 0 && run.refs.some((id) => Y.isDeleted(ds, id))) {
							deleter = entry;
							break;
						}
					}
				}
				if (deleter) {
					change = deleter.changeId ? (this.storage.getRecord("change", deleter.changeId) as unknown as StoredChange | undefined) : undefined;
					deletedBy = change ? change.author : OWNER;
					place = change
						? (change.edits?.find((e) => e.kind === "deleted")?.label ??
							change.places?.find((p) => p.kind === "deleted")?.label ??
							change.anchors[0]?.label ??
							change.summary)
						: undefined;
					if (!change) groupKey = `seq:${deleter.seq}`;
				} else if (run.refs[0]) {
					groupKey = `ref:${run.refs[0].client}:${run.refs[0].clock}`;
				}
			}
			const fallen = this.recordFallen({
				text: run.text,
				...(run.origin && { origin: run.origin }),
				tail: run.tail,
				...(place && { place }),
				...(deletedBy && { deletedBy }),
				at: this.now(),
				...(change && { changeId: change.id }),
				...(groupKey && { groupKey }),
				...(existingId && { existingId }),
			});
			if (this.#fallenByRef.size >= 1_024) this.#fallenByRef.clear();
			this.#fallenByRef.set(run.tail, fallen.id);
			for (const id of run.refs) this.#fallenByRef.set(`${id.client}:${id.clock}`, fallen.id);
		}
	}

	#requireRoom(bytes: Uint8Array): void {
		if (this.#sizeBound + bytes.byteLength <= LIMITS.documentBytes) return;
		// The bound counts deleted content too, so measure before refusing.
		const copy = this.#copy();
		Y.applyUpdate(copy, bytes);
		const size = Y.encodeStateAsUpdate(copy).byteLength;
		copy.destroy();
		if (size > LIMITS.documentBytes) {
			throw new DocumentError("too_large", `The document would be larger than ${LIMITS.documentBytes} bytes`, { limit: LIMITS.documentBytes });
		}
		this.#sizeBound = size - bytes.byteLength;
	}

	#copy(): Y.Doc {
		const copy = new Y.Doc();
		Y.applyUpdate(copy, Y.encodeStateAsUpdate(this.#doc));
		return copy;
	}

	#append(bytes: Uint8Array, author: Author, options: { changeId?: string; source?: unknown; bookkeeping?: boolean } = {}): number {
		const at = this.now();
		const seq = ++this.meta.seq;
		const { changeId, source } = options;
		this.storage.appendLog({ seq, at, bytes, ...(changeId && { changeId }) });
		let pendingBefore: Map<number, number> | undefined;
		if (this.#pendingOwnerUpdates.length > 0) {
			pendingBefore = new Map<number, number>();
			for (const pending of this.#pendingOwnerUpdates) {
				for (const struct of pending.structs) {
					if (struct instanceof Y.Item && !pendingBefore.has(struct.id.client)) {
						pendingBefore.set(struct.id.client, Y.getState(this.#doc.store, struct.id.client));
					}
				}
			}
		}
		Y.applyUpdate(this.#doc, bytes);
		if (pendingBefore) {
			const remaining: ReturnType<typeof Y.decodeUpdate>[] = [];
			for (const pending of this.#pendingOwnerUpdates) {
				this.#recordFallen(pending, pendingBefore, seq);
				if (this.#hasUnintegrated(pending)) remaining.push(pending);
			}
			this.#pendingOwnerUpdates.splice(0, this.#pendingOwnerUpdates.length, ...remaining);
		}
		this.#sizeBound += bytes.byteLength;
		this.#sinceCompaction.entries++;
		this.#sinceCompaction.bytes += bytes.byteLength;
		this.queue.push({ type: "update", bytes, ...(changeId && { changeId }), source });
		if (!options.bookkeeping) this.edited(author, at);
		if (this.#sinceCompaction.entries >= COMPACT_ENTRIES || this.#sinceCompaction.bytes >= COMPACT_BYTES) this.#compact();
		return seq;
	}

	#compact(): void {
		const forgotten = this.forgetSettledChanges();
		if (forgotten.length > 0) {
			// Not logged: the caller still needs its own `seq` to be the newest one. It only deletes, so no later entry builds on it.
			const update = this.#editAnchors((anchors) => dropAnchorsOf(anchors, forgotten));
			if (update) this.queue.push({ type: "update", bytes: update });
		}
		const base = Y.encodeStateAsUpdate(this.#doc);
		this.storage.putBlob("base", base);
		this.meta.baseSeq = this.meta.seq;
		this.#sizeBound = base.byteLength;
		this.#sinceCompaction = { entries: 0, bytes: 0 };
		this.#trimHistory();
	}

	/** The newest version before `seq`, or undefined when there is none. `versions` is oldest first, by seq. */
	#newestBefore(versions: readonly YjsVersion[], seq: number): YjsVersion | undefined {
		let lo = 0;
		let hi = versions.length - 1;
		let found: YjsVersion | undefined;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			const version = versions[mid]!;
			if (version.seq < seq) {
				found = version;
				lo = mid + 1;
			} else hi = mid - 1;
		}
		return found;
	}

	/**
	 * Keeps the log back to the oldest version that a revert or an undo of a revert still needs, within its size limit.
	 * Undo chains (`revertedSeq`, `revertedPlaceSeqs`) are never trimmed away.
	 */
	#trimHistory(): void {
		const versions = this.versions();
		const changes = this.storedChanges();
		const pending = changes.filter((change) => change.revertible).sort((a, b) => a.seq - b.seq);
		const undoChains = changes.filter((change) => change.revertedSeq !== undefined || change.revertedPlaceSeqs !== undefined);
		const floor = (): number | undefined => {
			let oldest: number | undefined;
			const consider = (seq: number) => {
				const base = this.#newestBefore(versions, seq);
				if (base && (oldest === undefined || base.seq < oldest)) oldest = base.seq;
			};
			for (const change of pending) consider(change.seq);
			for (const change of undoChains) {
				if (change.revertedSeq !== undefined) consider(change.revertedSeq);
				if (change.revertedPlaceSeqs) for (const seq of Object.values(change.revertedPlaceSeqs)) consider(seq);
			}
			return oldest;
		};
		for (;;) {
			const oldest = pending[0];
			if (oldest && !this.#newestBefore(versions, oldest.seq)) {
				pending.shift();
				this.expireChange(oldest);
				continue;
			}
			const through = floor();
			if (through !== undefined) this.storage.trimLog(Math.min(through, this.meta.baseSeq));
			else this.storage.trimLog(this.meta.baseSeq);
			if (!oldest || this.storage.logStats().bytes <= LIMITS.revertLogBytes) return;
			pending.shift();
			this.expireChange(oldest);
		}
	}

	/** An agent edit: checked and applied on a copy, then stored as one update. A repeated `changeId` returns the first answer. */
	applyAgentEdit(input: {
		agent: AgentRef;
		turnId: string;
		changeId: string;
		ops: AgentOp[];
		proposal?: string;
	}): { change: AgentChange; output: string } | ProposalAnswer {
		const agent = requireAgent(input.agent);
		const changeId = requireId(input.changeId);
		const earlier = this.#proposals.answered(changeId) ?? this.answered(changeId);
		if (earlier) return earlier;
		const { ops } = input;
		if (!Array.isArray(ops) || ops.length === 0 || ops.some((op) => typeof op?.op !== "string")) {
			throw new DocumentError("invalid_operation", "`ops` must be a list of operations, each with `op`");
		}
		if (ops.length > LIMITS.opsPerEdit) throw new DocumentError("too_large", `One edit has at most ${LIMITS.opsPerEdit} operations`);
		if (byteLength(JSON.stringify(ops)) > LIMITS.updateBytes) throw new DocumentError("too_large", `One edit is at most ${LIMITS.updateBytes} bytes`);

		if (this.meta.agentWrites === "review") {
			const store = this.#proposals;
			const draft = new ProposalDraft(this.#doc, this.#module, store, agent, true);
			try {
				return this.step(() => {
					const answer = draft.stage({ ...input, agent }, this.now());
					this.meta.lastAgent = agent;
					return answer;
				});
			} finally {
				draft.doc.destroy();
			}
		}
		if (input.proposal !== undefined) throw new DocumentError("conflict", "The document is in Direct mode. Read again before editing it.");
		const copy = this.#copy();
		const entries: { update: Uint8Array; result: ApplyResult; clients: Set<number> }[] = [];
		const outputs: string[] = [];
		let totalUpdateBytes = 0;
		let directPlaces: { places: DirectPlace[]; inverseBlob: Uint8Array } | undefined;
		try {
			if (this.#module.reviewPlaces) {
				const before = Y.encodeStateVector(copy);
				let changed = false;
				copy.once("update", () => {
					changed = true;
				});
				const whole = copy.transact(() => this.#module.apply(copy, ops));
				if (!changed) throw new DocumentError("invalid_operation", "This edit changes nothing: the document already has this content");
				if (whole.output) outputs.push(whole.output);
				const update = Y.encodeStateAsUpdate(copy, before);
				if (update.byteLength > LIMITS.updateBytes) {
					throw new DocumentError("too_large", `One edit is at most ${LIMITS.updateBytes} bytes`, { limit: LIMITS.updateBytes });
				}
				const size = Y.encodeStateAsUpdate(copy).byteLength;
				if (size > LIMITS.documentBytes) {
					throw new DocumentError("too_large", `The document would be larger than ${LIMITS.documentBytes} bytes`, { limit: LIMITS.documentBytes });
				}
				directPlaces = this.#directPlaces(copy);
				entries.push({ update, result: whole, clients: new Set<number>() });
			} else {
				const writers = new Map<number, (typeof entries)[number]>();
				const remember = (entry: (typeof entries)[number]) => {
					for (const cid of entry.clients) writers.set(cid, entry);
				};
				let partIndex = 0;
				for (const op of ops) {
					for (const apply of proposalParts(copy, this.#module, op)) {
						do {
							copy.clientID++;
						} while (copy.store.clients.has(copy.clientID));
						const needPair = this.#module.type !== "text" && !!this.#module.proposalPlace;
						const beforeDoc = needPair ? forkDocument(copy, this.#module) : undefined;
						let delta: Uint8Array | undefined;
						const capture = (u: Uint8Array) => {
							delta = u;
						};
						copy.on("update", capture);
						let partResult: ApplyResult;
						try {
							partResult = copy.transact(apply);
						} finally {
							copy.off("update", capture);
						}
						try {
							if (partResult.output) outputs.push(ops.length > 1 ? partResult.output.replace(/^1\./, `${partIndex + 1}.`) : partResult.output);
							partIndex++;
							if (!delta) continue;
							totalUpdateBytes += delta.byteLength;
							if (totalUpdateBytes > LIMITS.updateBytes) {
								throw new DocumentError("too_large", `One edit is at most ${LIMITS.updateBytes} bytes`, { limit: LIMITS.updateBytes });
							}
							if (!partResult.edits && beforeDoc && this.#module.proposalPlace) {
								const place = this.#module.proposalPlace(beforeDoc, copy);
								if (place) {
									const { anchor: _old, ...pair } = place;
									partResult = { ...partResult, edits: [{ ...pair, ...(pair.kind !== "deleted" && partResult.anchors.length === 1 && { anchor: 0 }) }] };
								}
							}
						} finally {
							beforeDoc?.destroy();
						}
						const { added, depends } = proposalIds(delta);
						const related: (typeof entries)[number][] = [];
						for (const cid of depends) {
							const source = writers.get(cid);
							if (source && !related.includes(source)) related.push(source);
						}
						const clients = new Set<number>(added.clients.keys());
						if (related.length === 0) {
							const entry = { update: delta, result: partResult, clients };
							entries.push(entry);
							remember(entry);
						} else {
							// Dependent operations share one atomic revertible change so reverting never orphans a dependent edit.
							const mergedUpdate = Y.mergeUpdates([...related.map((e) => e.update), delta]);
							const mergedClients = new Set<number>([...related.flatMap((e) => [...e.clients]), ...clients]);
							const mergedAnchors = [...related.flatMap((e) => e.result.anchors), ...partResult.anchors];
							const mergedEdits = [
								...related.flatMap((e) => e.result.edits ?? []),
								...(partResult.edits ?? []).map((ed) =>
									ed.anchor !== undefined ? { ...ed, anchor: ed.anchor + related.reduce((n, e) => n + e.result.anchors.length, 0) } : ed,
								),
							];
							const mergedEntry = {
								update: mergedUpdate,
								result: {
									summary: related.length + 1 === 1 ? partResult.summary : `Made ${related.length + 1} edits`,
									anchors: mergedAnchors,
									...(mergedEdits.length > 0 && { edits: mergedEdits }),
									output: partResult.output,
								},
								clients: mergedClients,
							};
							const firstIdx = entries.indexOf(related[0]!);
							for (const rel of related) {
								const idx = entries.indexOf(rel);
								if (idx >= 0) entries.splice(idx, 1);
							}
							entries.splice(firstIdx >= 0 ? firstIdx : entries.length, 0, mergedEntry);
							remember(mergedEntry);
						}
					}
				}
				if (entries.length === 0) throw new DocumentError("invalid_operation", "This edit changes nothing: the document already has this content");
				const size = Y.encodeStateAsUpdate(copy).byteLength;
				if (size > LIMITS.documentBytes) {
					throw new DocumentError("too_large", `The document would be larger than ${LIMITS.documentBytes} bytes`, { limit: LIMITS.documentBytes });
				}
			}
		} finally {
			copy.destroy();
		}
		const author: Author & { kind: "agent" } = { kind: "agent", agent };
		const combinedOutput = outputs.join("\n");
		return this.step(() => {
			this.versionBefore(`${actorKey(author)}:${input.turnId}`, this.meta.updatedAt);
			this.meta.lastAgent = agent;
			if (entries.length === 1) {
				const entry = entries[0]!;
				this.#append(entry.update, author, { changeId });
				if (directPlaces) this.storage.putBlob(PLACES + changeId, directPlaces.inverseBlob);
				return this.recordChange(
					{ changeId, agent, turnId: input.turnId, ...(directPlaces && { places: directPlaces.places }) },
					{ ...entry.result, output: combinedOutput || entry.result.output },
				);
			}
			let firstAnswer: { change: AgentChange; output: string } | undefined;
			for (const [index, entry] of entries.entries()) {
				const id = index === 0 ? changeId : `${changeId}:${index}`;
				this.#append(entry.update, author, { changeId: id });
				const recorded = this.recordChange(
					{ changeId: id, agent, turnId: input.turnId, groupId: changeId },
					{ ...entry.result, output: index === 0 ? combinedOutput : "" },
				);
				if (index === 0) firstAnswer = recorded;
			}
			return firstAnswer!;
		});
	}

	/** Captures per-place descriptors and inverse deltas for a Direct canvas/diagram change touching 2+ places. */
	#directPlaces(target: Y.Doc): { places: DirectPlace[]; inverseBlob: Uint8Array } | undefined {
		const review = this.#module.reviewPlaces;
		if (!review) return undefined;
		const forward = review.compare(this.#doc, target);
		if (forward.length < 2) return undefined;
		const inverse = review.compare(target, this.#doc);
		const inverseByKey = new Map(inverse.map((part) => [part.key, part]));
		const places: DirectPlace[] = [];
		const keptInverse = [];
		for (const part of forward) {
			const inv = inverseByKey.get(part.key);
			if (!inv) continue;
			keptInverse.push(inv);
			places.push({
				key: part.key,
				label: part.label,
				kind: part.kind,
				...(part.anchor && { anchor: part.anchor }),
				...(part.detail && { detail: part.detail }),
				...(part.before && { before: part.before }),
				...(part.after && { after: part.after }),
				status: "pending",
			});
		}
		if (places.length < 2) return undefined;
		return { places, inverseBlob: packPlaces(keptInverse).update };
	}

	/** A monotone observation, including the owner's changes and history operations. */
	get revision(): number {
		return this.meta.seq;
	}

	/** Reconstruct only a contiguous, retained history. Never fill a gap from the live state. */
	#observed(seq: number | undefined, copy: Y.Doc): Y.Doc | null {
		if (seq === this.revision) return copy;
		if (seq === undefined) return null;
		if (!Number.isSafeInteger(seq) || seq < 0 || seq > this.revision)
			throw new DocumentError("invalid_request", "Invalid document observation");
		const base = this.versions()
			.filter((v) => v.seq <= seq)
			.sort((a, b) => b.seq - a.seq)[0];
		if (!base) return null;
		const old = new Y.Doc();
		Y.applyUpdate(old, this.versionState(base.id));
		let last = base.seq;
		if (last < seq) {
			for (const entry of this.storage.readLog(last)) {
				if (entry.seq !== last + 1) break;
				Y.applyUpdate(old, entry.bytes);
				last = entry.seq;
				if (last === seq) break;
			}
		}
		if (last === seq) return old;
		old.destroy();
		return null;
	}

	/**
	 * Only a trusted synchronous adapter receives the draft. The guest can never
	 * obtain a Y.Doc, nor yield between reading the snapshot and committing it.
	 */
	#proposeScript(
		input: { agent: AgentRef; turnId: string; changeId: string; dryRun?: boolean; seen?: number },
		run: (copy: Y.Doc, observed: Y.Doc | null) => ApplyResult & { replies?: { threadId: string; text: string }[]; advance: boolean },
	) {
		const draft = new ProposalDraft(this.#doc, this.#module, this.#proposals, input.agent, true);
		let old: Y.Doc | null = null;
		try {
			old = this.#observed(input.seen, draft.doc);
			let changed = false;
			draft.doc.once("update", () => {
				changed = true;
			});
			const result = draft.doc.transact(() => run(draft.doc, old));
			if (result.output.length > 8000) throw new DocumentError("too_large", "The script result exceeds the history limit");
			const preview = new Error("preview");
			try {
				return this.step(() => {
					this.scriptReplies({ ...input, ...(result.replies && { replies: result.replies }) });
					const proposal = changed ? draft.stageCanvas(input, this.now(), result) : undefined;
					if (input.dryRun) throw preview;
					if (proposal) this.meta.lastAgent = input.agent;
					return { ...(proposal ?? { output: result.output }), ...(result.advance && { seen: this.revision }) };
				});
			} catch (error) {
				if (error !== preview) throw error;
				return { output: result.output };
			}
		} finally {
			if (old && old !== draft.doc) old.destroy();
			draft.doc.destroy();
		}
	}

	applyAgentScript(
		input: { agent: AgentRef; turnId: string; changeId: string; dryRun?: boolean; seen?: number },
		run: (copy: Y.Doc, observed: Y.Doc | null) => ApplyResult & { replies?: { threadId: string; text: string }[]; advance: boolean },
	): { change?: AgentChange; output: string; seen?: number; replayed?: boolean; proposed?: true; proposals?: ProposalRef[] } {
		const agent = requireAgent(input.agent);
		const changeId = requireId(input.changeId);
		const prior = !input.dryRun && (this.#proposals.answered(changeId) ?? this.answered(changeId));
		if (prior) return { ...prior, replayed: true };
		if (this.meta.agentWrites === "review" && this.#module.reviewPlaces) return this.#proposeScript({ ...input, agent, changeId }, run);
		if (this.meta.agentWrites === "review")
			throw new DocumentError("forbidden", "Scripts cannot write a document in Review mode. Use document_edit to propose source changes.");

		const copy = this.#copy();
		let old: Y.Doc | null = null;
		let result: ReturnType<typeof run>;
		let update: Uint8Array | undefined;
		let directPlaces: { places: DirectPlace[]; inverseBlob: Uint8Array } | undefined;
		try {
			old = this.#observed(input.seen, copy);
			const before = Y.encodeStateVector(copy);
			let changed = false;
			copy.once("update", () => {
				changed = true;
			});
			result = copy.transact(() => run(copy, old));
			if (result.output.length > 8000) throw new DocumentError("too_large", "The script result exceeds the history limit");
			if (changed) {
				update = Y.encodeStateAsUpdate(copy, before);
				if (update.byteLength > LIMITS.updateBytes)
					throw new DocumentError("too_large", "The script's update exceeds the per-edit byte limit");
				if (Y.encodeStateAsUpdate(copy).byteLength > LIMITS.documentBytes)
					throw new DocumentError("too_large", "The script would exceed the document size limit");
				if (!input.dryRun && this.#module.reviewPlaces) directPlaces = this.#directPlaces(copy);
			}
		} finally {
			if (old && old !== copy) old.destroy();
			copy.destroy();
		}
		const { replies, output, advance } = result;
		const observation = () => (advance && !input.dryRun ? { seen: this.revision } : {});
		if (!update && !replies?.length) return { output, ...observation() };
		const author = { kind: "agent" as const, agent };
		// A preview exercises the same reply checks without writing or sending events.
		if (input.dryRun) {
			if (replies?.length) {
				const preview = new Error("preview");
				try {
					this.step(() => {
						this.scriptReplies({ agent, changeId, replies });
						throw preview;
					});
				} catch (error) {
					if (error !== preview) throw error;
				}
			}
			return { output };
		}
		return this.step(() => {
			this.scriptReplies({ agent, changeId, replies });
			if (!update) return { output, ...observation() };
			this.versionBefore(`${actorKey(author)}:${input.turnId}`, this.meta.updatedAt);
			this.meta.lastAgent = agent;
			this.#append(update, author, { changeId });
			if (directPlaces) this.storage.putBlob(PLACES + changeId, directPlaces.inverseBlob);
			const answer = this.recordChange(
				{ changeId, agent, turnId: input.turnId, ...(directPlaces && { places: directPlaces.places }) },
				result,
			);
			return { ...answer, ...observation() };
		});
	}

	// ------------------------------------------------------------------ output of a compilation

	/** Whether this type has an output at all. */
	requireOutput(): (doc: Y.Doc) => string {
		if (!this.#module.outputRevision) throw new DocumentError("unsupported_type", `Documents of type "${this.meta.type}" are not compiled, so there is no output to read`);
		return this.#module.outputRevision;
	}
	setOutputReport(report: DocumentOutputReport): void {
		this.requireOutput();
		this.storage.putRecord("output", "report", stored(requireReport(report)));
	}
	agentOutput(): AgentOutputView {
		const revision = this.requireOutput()(this.#doc);
		const report = this.storage.getRecord("output", "report") as unknown as DocumentOutputReport | undefined;
		return report ? { state: report.revision === revision ? "current" : "outdated", report } : { state: "none" };
	}

	// ------------------------------------------------------------------ anchors in the document

	protected override presentAnchor(key: string, anchor: DocAnchor): DocAnchor {
		return anchorsOf(this.#doc).get(key) ?? anchor;
	}
	protected override threadAdded({ id, anchor }: Thread): void {
		this.#bookkeep((anchors) => {
			if (!anchors.has(`thread:${id}`)) anchors.set(`thread:${id}`, anchor);
		});
	}
	protected override threadDeleted(threadId: string): void {
		this.#forgetAnchors(`thread:${threadId}`);
	}
	protected override changeAdded(change: StoredChange): void {
		this.#bookkeep((anchors) => {
			change.anchors.forEach((anchor, i) => anchors.set(`change:${change.id}:${i}`, anchor));
		});
	}
	protected override changeSettled(change: StoredChange): void {
		this.#forgetAnchors(`change:${change.id}`);
	}
	/** Its anchors go where `forgetSettledChanges` is called: taking them away is an update of its own. */
	protected override changeForgotten(id: string): void {
		this.storage.deleteBlob(PLACES + id);
	}
	protected override placesDecided(id: string): void {
		this.storage.deleteBlob(PLACES + id);
	}
	/** Edits the shared anchors without counting as an edit of the document. */
	#bookkeep(edit: (anchors: Anchors) => void): void {
		const update = this.#editAnchors(edit);
		if (update) this.#append(update, OWNER, { bookkeeping: true });
	}
	#editAnchors(edit: (anchors: Anchors) => void): Uint8Array | undefined {
		// Written to the live document directly: a failed step reads it again from storage.
		let update: Uint8Array | undefined;
		const listen = (bytes: Uint8Array) => {
			update = bytes;
		};
		this.#doc.on("update", listen);
		this.#doc.transact(() => edit(anchorsOf(this.#doc)));
		this.#doc.off("update", listen);
		return update;
	}
	#forgetAnchors(prefix: string): void {
		this.#bookkeep((anchors) => {
			for (const key of [...anchors.keys()]) if (key === prefix || key.startsWith(`${prefix}:`)) anchors.delete(key);
		});
	}

	// ------------------------------------------------------------------ history

	protected override prepareRevert(change: StoredChange, placeKey?: string): () => { revertedSeq: number } {
		// A place that was reverted and came back was written by a later update, so the first one alone no longer tells what to undo.
		const piecemeal = change.places?.some((p) => p.status !== "pending") || (change.places && change.revertedPlaceSeqs);
		if (placeKey !== undefined || piecemeal) {
			const blob = this.storage.getBlob(PLACES + change.id);
			if (!blob || !this.#module.reviewPlaces) {
				throw new DocumentError("history_expired", "This place can no longer be reverted on its own; restore an earlier version instead");
			}
			const inverseParts = unpackPlaces({ base: Uint8Array.of(1), update: blob });
			const keys =
				placeKey !== undefined
					? new Set([placeKey])
					: new Set((change.places ?? []).filter((p) => p.status === "pending").map((p) => p.key));
			const selected = inverseParts.filter((part) => keys.has(part.key));
			if (selected.length === 0) throw new DocumentError("not_found", "Nothing left to revert in this change.");
			const { update, conflicts } = acceptedPlaces(this.#doc, this.#module, selected);
			if (!update || conflicts.size > 0) {
				const reason = conflicts.values().next().value ?? "The content this change wrote has been changed since";
				throw DocumentError.conflict(reason, []);
			}
			this.#requireRoom(update);
			return () => ({ revertedSeq: this.#append(update, OWNER) });
		}
		const base = this.versions().filter((v) => v.seq < change.seq).reduce<YjsVersion | undefined>((best, v) => (!best || v.seq > best.seq ? v : best), undefined);
		if (!base) throw new Error(`change ${change.id} is marked revertible without a version before it`);
		const log = [...this.storage.readLog(base.seq)];
		const outcome = revertChange({
			base: this.versionState(base.id),
			updates: (function* () {
				for (const entry of log) yield { bytes: entry.bytes, isChange: entry.seq === change.seq };
			})(),
			roots: this.#module.roots,
			liveVector: this.stateVector(),
		});
		if (!outcome.ok) {
			const conflicts = change.anchors.flatMap((anchor, i) => {
				const place = this.resolve(this.presentAnchor(`change:${change.id}:${i}`, anchor));
				return place.state === "attached" ? [{ address: place.address, current: place.excerpt }] : [];
			});
			throw DocumentError.conflict(outcome.detail, conflicts);
		}
		this.#requireRoom(outcome.update);
		return () => ({ revertedSeq: this.#append(outcome.update, OWNER) });
	}

	protected override prepareUndoRevert(change: StoredChange, placeKey?: string): () => number {
		const targetSeq = placeKey !== undefined ? change.revertedPlaceSeqs?.[placeKey] : change.revertedSeq;
		if (targetSeq === undefined) throw new DocumentError("history_expired", "This revert can no longer be undone on its own.");
		const base = this.versions().filter((v) => v.seq < targetSeq).reduce<YjsVersion | undefined>((best, v) => (!best || v.seq > best.seq ? v : best), undefined);
		if (!base) throw new DocumentError("history_expired", "This revert can no longer be undone on its own.");
		const log = [...this.storage.readLog(base.seq)];
		if (log.length === 0 || log[0]!.seq !== base.seq + 1 || !log.some((entry) => entry.seq === targetSeq)) {
			throw new DocumentError("history_expired", "This revert can no longer be undone on its own.");
		}
		const outcome = revertChange({
			base: this.versionState(base.id),
			updates: (function* () {
				for (const entry of log) yield { bytes: entry.bytes, isChange: entry.seq === targetSeq };
			})(),
			roots: this.#module.roots,
			liveVector: this.stateVector(),
		});
		if (!outcome.ok) {
			throw DocumentError.conflict(outcome.detail, []);
		}
		this.#requireRoom(outcome.update);
		return () => this.#append(outcome.update, change.author, { changeId: change.id });
	}

	protected override prepareRestore(versionId: string): () => void {
		const old = new Y.Doc();
		const copy = this.#copy();
		try {
			Y.applyUpdate(old, this.versionState(versionId));
			const before = Y.encodeStateVector(copy);
			copy.transact(() => (this.#module.restore ? this.#module.restore(copy, old) : restoreContent(copy, old, this.#module.roots)));
			const update = Y.encodeStateAsUpdate(copy, before);
			this.#requireRoom(update);
			return () => void this.#append(update, OWNER);
		} finally {
			old.destroy();
			copy.destroy();
		}
	}

	protected override versions(): YjsVersion[] {
		return this.storage.listRecords("version") as unknown as YjsVersion[];
	}
	protected override recordVersion({ id, createdAt, authors, name, summary, kind }: NewVersion): YjsVersion {
		const bytes = Y.encodeStateAsUpdate(this.#doc);
		const clean = cleanVersionSummary(summary);
		const version: YjsVersion = { id, createdAt, authors, ...(name && { name }), ...(clean && { summary: clean }), kind, bytes: bytes.byteLength, seq: this.meta.seq };
		this.storage.putBlob(`version:${id}`, bytes);
		this.storage.putRecord("version", id, stored(version));
		return version;
	}
	protected override renameVersion(version: DocumentVersion, name: string | null): DocumentVersion {
		const { name: _name, ...rest } = version;
		const next = name === null ? rest : { ...rest, name };
		this.storage.putRecord("version", version.id, stored(next));
		return next;
	}
	protected override dropVersions(ids: string[]): void {
		for (const id of ids) {
			this.storage.deleteRecord("version", id);
			this.storage.deleteBlob(`version:${id}`);
		}
		this.#trimHistory();
	}
	protected override retentionByteBudget(): number {
		return this.#snapshotBytes;
	}
	/** The newest version before each change that can still be reverted, and before each revert that can still be undone. */
	protected override protectedVersionIds(): ReadonlySet<string> {
		const versions = this.versions();
		const ids = new Set<string>();
		const protect = (seq: number): void => {
			const base = this.#newestBefore(versions, seq);
			if (base) ids.add(base.id);
		};
		for (const change of this.storedChanges()) {
			if (change.revertible) protect(change.seq);
			if (change.revertedSeq !== undefined) protect(change.revertedSeq);
			if (change.revertedPlaceSeqs) for (const seq of Object.values(change.revertedPlaceSeqs)) protect(seq);
		}
		return ids;
	}

	destroy(): void {
		this.#doc.destroy();
	}
}
