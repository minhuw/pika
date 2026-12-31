/**
 * The one place that decides about a table document. Rows, columns, and views are the engine's, comments and the list of changes are
 * shared with the other types, and both are written in one transaction.
 *
 * How a failure is taken back: a refused edit is rolled back by the engine alone, and the step goes on. When the step itself fails after
 * the engine had returned, the engine believes in something that is gone: it is reset, which ends all open queries, and the hub is told.
 */
import {
	type AgentRef,
	type AnchorResolution,
	type Author,
	type Conflict,
	DOCUMENT_LIMITS,
	type DocAnchor,
	type DocumentCommand,
	cleanVersionSummary,
	DocumentError,
	droppableVersions,
	type DocumentTypeModule,
	type DocumentVersion,
	type JsonValue,
	newId,
	type PlaceDelta,
	type ProposalDecision,
	type ProposalEvent,
	type ProposalRef,
	type RevertKept,
} from "@pika/documents";
import {
	actorKey,
	anchorsOfParts,
	decidePlaces,
	type NewVersion,
	newMeta,
	ProposalStore,
	requireAgent,
	requireId,
	SharedAuthority,
	type SharedEvent,
	type StoredChange,
	type StoredVersion,
	stagePlaces,
	unpackPlaces,
} from "@pika/documents/authority";
import type { DocumentStorage } from "@pika/documents/storage";
import {
	addressOfPlace, type AgentEditRowsRequest, type AgentEditRowsResult, type AgentSchemaEdit, type AgentSchemaResult, placeOfAddress, placeOfAnchor, type RowId, type TableOp,
	type TableSchema, tableAnchor, type TableRangeIds, type UndoResult, type WireEditResult,
} from "@pika/documents/table";
import { type Client, type Commit, type OwnCommit, type Refusal, type SeedOptions, TableEngine, type TableSql, type Touched } from "../engine/index.ts";
import { tableType } from "../index.ts";
import { CsvImports } from "./csv-import.ts";
import { type PageEvent, TablePages } from "./pages.ts";
import { requireOutput, requireSummary, requireZone, type ScriptOutcome, scriptSummary, scriptTable, type TableScript } from "./script.ts";
import type { TableOpSnapshot } from "../review.ts";

export const TABLE_SCHEMA_VERSION = 1;
const OWNER: Author = { kind: "owner" };
/** Bytes of log and old versions together. */
const HISTORY_BYTES = 24 * 1024 * 1024;
/** At most so much of it for pages: beyond it the oldest automatic versions go. */
const PAGE_HISTORY_BYTES = 8 * 1024 * 1024;
/** The history is measured after so many changes. */
const MEASURE_EVERY = 64;
/** Anchors stored with a change. */
const ANCHORS = 100;
/** While somebody writes on a page, its row counts as edited at most this often. */
const PAGE_EDIT_MS = 5_000;
/** The ids of its replies are longer, and have 128 characters at most. */
const SCRIPT_ID_CHARS = 124;

const operations = (parts: PlaceDelta[]) => parts.map((p) => p.payload as TableOpSnapshot);
export type TableEvent =
	| ProposalEvent
	/** The table changed. `source` made the change and has its effects already. */
	| { type: "table"; touched: Touched; source?: unknown }
	| PageEvent
	/** Open queries ended without a message. */
	| { type: "table.reset" }
	| { type: "table.versions_gone"; ids: string[] };

export interface TableAuthorityOptions {
	/** `storage` and `sql` are the same database: a transaction of one holds writes of the other, and transactions nest. */
	storage: DocumentStorage;
	sql: TableSql;
	/** The type of the pages of rows: `textModule` of `@pika/docs-text`. */
	pages: DocumentTypeModule;
	now: () => number;
	emit: (event: SharedEvent | TableEvent) => void;
	/** The calendar of the owner, for agents that name none. UTC when absent. */
	timeZone?: string;
	/** How the import of a file lets other events run between two steps. A timer when absent. */
	pause?: () => Promise<void>;
}
/** One call of an agent that edits. */
export interface AgentCall {
	agent: AgentRef;
	turnId: string;
	/** At most 124 characters, because replies add to it. */
	changeId: string;
}
/** What the owner reads of a change, and what the agent gets. */
export interface AgentReport {
	summary: string;
	output: string;
	replies?: { threadId: string; text: string }[];
}
export type TableReads = Pick<
	TableEngine,
	| "schema"
	| "rowCount"
	| "revision"
	| "schemaMessage"
	| "openQuery"
	| "openVersion"
	| "rowMessages"
	| "resolve"
	| "previewColumnChange"
	| "describe"
	| "query"
	| "row"
	| "summarize"
	| "openExport"
	| "inspectExport"
>;

export class TableAuthority extends SharedAuthority<TableEvent> {
	readonly #engine: TableEngine;
	readonly #pages: TablePages;
	readonly #emit: TableAuthorityOptions["emit"];
	readonly #timeZone: string;
	/** CSV files of the owner, over HTTP. `previewCsv` is in "@pika/docs-table", and exports are in `reads`. */
	readonly imports: CsvImports;
	/** A call of the engine returned in the present step. */
	#returned = false;
	#unmeasured = MEASURE_EVERY;
	#pageEditedAt = new Map<RowId, number>();

	/** Creates the table in empty storage: with the schema given, with rows for a test, or with one text column. */
	static create(options: TableAuthorityOptions, input: { id: string; title: string; author?: Author; schema?: TableSchema; seed?: SeedOptions }): TableAuthority {
		const { storage, sql, now } = options;
		const { id, title, author, schema, seed } = input;
		const meta = newMeta({ storage, now, schemaVersion: TABLE_SCHEMA_VERSION }, { id, type: tableType.type, title, ...(author && { author }) });
		storage.transaction(() => {
			const engine = new TableEngine(sql, { now });
			if (seed) engine.seed(seed);
			else engine.create({ changeId: "create", author: meta.lastEditor, at: meta.createdAt }, schema);
			engine.recordVersion({ id: "ver_initial", kind: "auto", at: meta.createdAt });
			storage.putRecord("meta", "meta", meta as unknown as JsonValue);
		});
		return new TableAuthority(options);
	}

	constructor({ storage, sql, pages, now, emit, timeZone = "UTC", pause }: TableAuthorityOptions) {
		super({ storage, schemaVersion: TABLE_SCHEMA_VERSION, now, emit });
		this.#emit = emit;
		this.#timeZone = timeZone;
		this.#pages = new TablePages(storage, pages, { all: () => this.#versionIds(), newest: () => this.#engine.newestVersion() });
		this.#engine = new TableEngine(sql, { now, pages: this.#pages });
		this.imports = new CsvImports({
			storage, sql, now, engine: this.#engine, ...(pause && { pause }),
			write: (call, record) => {
				this.#turnOf("owner");
				this.step(() => {
					const { result, touched } = this.#write(call);
					record(result);
					this.#changed(touched, OWNER);
				});
			},
		});
		this.tidyOnce(() => {
			this.forgetSettledChanges();
			for (const id of this.#pages.undoIds()) if (!this.storage.getRecord("change", id)) this.#pages.forgetUndo(id);
			this.#dropPurgedPages();
		});
	}

	protected override canReview() {
		return true;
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
				if (command.mode !== "direct" && command.mode !== "review") throw new DocumentError("invalid_request", "Choose Direct or Review.");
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
				return this.step(() => this.#decide(command.items, command.type === "proposal.accept") as unknown as JsonValue);
			default:
				return super.execute(command, entryId);
		}
	}
	#decide(items: ProposalRef[], accept: boolean) {
		if (!Array.isArray(items) || !items.length || items.length > DOCUMENT_LIMITS.openProposals)
			throw new DocumentError("invalid_request", "Choose one or more proposals.");
		const choices = new Map<string, ProposalRef>();
		for (const item of items) {
			const id = requireId(item?.id);
			if (!Number.isSafeInteger(item.revision) || item.revision < 1 || choices.has(id))
				throw new DocumentError("invalid_request", "Name each proposal and the revision you saw once.");
			choices.set(id, item);
		}
		const store = this.#proposals;
		const decision: ProposalDecision = { decided: [], left: [] };
		for (const record of store.list().sort((a, b) => a.createdAt - b.createdAt)) {
			const { id, revision, author, turnId } = record;
			const seen = choices.get(id);
			if (!seen) continue;
			choices.delete(id);
			if (seen.revision !== revision) {
				decision.left.push({ id, why: "The agent updated this proposal. Review it again." });
				continue;
			}
			decidePlaces(
				store,
				store.load(record),
				seen,
				decision,
				this.now(),
				accept
					? (parts, idOf, summaryOf) => {
							const conflicts = this.#engine.inspectReview(operations(parts));
							const valid = parts.filter((p) => !conflicts.has(p.key));
							if (valid.length) {
								const changeId = idOf(valid.length);
								this.versionBefore(actorKey(author) + ":" + turnId, this.meta.updatedAt);
								const { touched } = this.#write((engine) => engine.acceptReview({ changeId, author, turnId }, operations(valid)));
								this.#changed(touched, author);
								this.meta.lastAgent = author.agent;
								this.recordChange(
									{ changeId, agent: author.agent, turnId, accepted: true },
									{ summary: summaryOf(valid), anchors: anchorsOfParts(valid), output: "" },
								);
								const kept = this.#write((engine) => engine.keep(changeId));
								if (kept.touched) this.queue.push({ type: "table", touched: kept.touched });
							}
							return { valid, conflicts };
						}
					: undefined,
			);
		}
		for (const id of choices.keys()) decision.left.push({ id, why: "This proposal was decided or combined with another one." });
		return decision;
	}

	/** A named request describes the proposal without running another
	 * agent's changes as this agent's own. Never expose replay payloads. */
	proposalForRead(id: string) {
		const store = this.#proposals;
		const record = store.list().find((entry) => entry.id === requireId(id));
		if (!record) throw new DocumentError("not_found", "This proposal is no longer open.");
		const parts = unpackPlaces(store.load(record).patch);
		const conflicts = this.#engine.inspectReview(operations(parts));
		const addresses = new Map<string, string>();
		for (const part of parts) {
			if (!conflicts.has(part.key) || !part.anchor) continue;
			const place = placeOfAnchor(part.anchor);
			if (place) addresses.set(part.key, addressOfPlace(place));
		}
		const current = new Map<string, AnchorResolution>();
		const all = [...addresses.values()];
		for (let i = 0; i < all.length; i += ANCHORS) {
			for (const [address, hit] of Object.entries(this.#engine.resolve(all.slice(i, i + ANCHORS)))) current.set(address, hit);
		}
		return {
			author: record.author.agent.name,
			summary: record.summary,
			places: parts.map(({ key, label, kind, before, after }) => {
				const hit = current.get(addresses.get(key) ?? "");
				return { key, label, kind, before, after, why: conflicts.get(key),
					...(hit && { current: hit.state === "attached" ? { text: hit.excerpt } : null }) };
			}),
		};
	}

	#draft(author: Author) {
		const store = this.#proposals;
		const own = store.list().filter((e) => actorKey(e.author) === actorKey(author)).map((e) => store.load(e));
		const previous = own.flatMap((entry) => unpackPlaces(entry.patch));
		const stale = this.#engine.inspectReview(operations(previous));
		return { own, stale, prior: operations(previous.filter((p) => !stale.has(p.key))) };
	}

	/** The same private view as a subsequent script, including address
	 * reads of rows or columns that exist only in this agent's draft. */
	readForAgent<T>(agent: AgentRef, read: (reads: TableReads, skipped: number) => T): T {
		if (this.meta.agentWrites !== "review") return read(this.reads, 0);
		const author = { kind: "agent" as const, agent: requireAgent(agent) };
		const { prior, stale } = this.#draft(author);
		if (!prior.length) return read(this.reads, stale.size);
		return this.step(() => {
			const { result } = this.#write((engine) =>
				engine.review({ changeId: newId("read"), author }, () => read(engine, stale.size), prior),
			);
			if (!result.ok) throw new DocumentError("conflict", "The table changed. Read it again.");
			return result.value;
		});
	}

	#reviewScript(
		input: AgentCall & { expectedRevision?: number; dryRun?: boolean; summary?: string },
		script: TableScript,
		timeZone: string,
	): ScriptOutcome {
		const { agent, turnId, changeId, dryRun, expectedRevision } = input;
		const author = { kind: "agent" as const, agent };
		const comments = this.scriptComments(agent);
		const revision = this.#engine.revision;
		const store = this.#proposals;
		const { own, stale, prior } = this.#draft(author);
		return this.step(() => {
			const { result, parts, wrote } = this.#write((engine) =>
				engine.review(
					{ changeId, author, turnId, ...(expectedRevision !== undefined && { expectedRevision }) },
					(table) => {
						const value = script(scriptTable(table, { revision, timeZone, comments }));
						return { output: requireOutput(value?.output), replies: value.replies };
					},
					prior,
				),
			);
			if (!result.ok) {
				const { ok: _, ...refusal } = result;
				return { ok: false, refusal, revision };
			}
			const { output, replies } = result.value;
			if (dryRun) return { ok: true, output, revision };
			this.scriptReplies({ agent, changeId, ...(replies && { replies }) });
			if (!wrote) return { ok: true, output, revision };
			// An independent script remains an independent card. If this one
			// changed a draft value, keep the rest of that earlier card too.
			const next = new Map(parts.map((p) => [p.key, p]));
			const related = own.filter((entry) => {
				const original = unpackPlaces(entry.patch);
				const revised = original.some((p) =>
					stale.has(p.key) ? next.has(p.key) : JSON.stringify(next.get(p.key)?.payload) !== JSON.stringify(p.payload),
				);
				if (revised) {
					for (const p of original) if (stale.has(p.key) && !next.has(p.key)) next.set(p.key, p);
				} else for (const p of original) if (!stale.has(p.key)) next.delete(p.key);
				return revised;
			});
			if (!next.size) {
				for (const { edit } of related) store.remove(edit.id);
				return { ok: true, output, revision };
			}
			const summary = requireSummary(input.summary) ?? "Change " + next.size + (next.size === 1 ? " place" : " places") + " in the table";
			const answer = stagePlaces(store, input, this.now(), { summary, output, anchors: [] }, [...next.values()], related);
			return { ok: true, output, revision, proposed: true, proposals: answer.proposals };
		});
	}

	/** Everything that only reads. */
	get reads(): TableReads {
		return this.#engine;
	}

	// ------------------------------------------------------------------ steps

	protected override step<T>(run: () => T): T {
		this.#returned = false;
		return super.step(run);
	}
	/** Every write of the engine inside a step goes through here. A call that throws has taken itself back. */
	#write<T>(call: (engine: TableEngine) => T): T {
		const result = call(this.#engine);
		this.#returned = true;
		return result;
	}
	protected override reloadContent(): void {
		this.#pages.forget();
		if (!this.#returned) return;
		this.#engine.reset();
		this.#emit({ type: "table.reset" });
	}
	/** Records a version before the change, if one is due. In a step of its own: a refused change must not take the engine back with it. */
	#turnOf(actor: string): void {
		this.step(() => this.versionBefore(actor, this.meta.updatedAt));
	}
	#changed(touched: Touched | undefined, author: Author, source?: unknown): void {
		if (!touched) return;
		this.meta.seq++;
		this.#unmeasured++;
		this.queue.push({ type: "table", touched, source }, ...this.#pages.events());
		for (const [id, isReplaced] of this.#engine.overwritten(touched.overwritten)) this.markReplaced(id, isReplaced);
		this.edited(author, this.now());
	}

	// ------------------------------------------------------------------ the owner

	/** `messages` of the answer go to the client before its `ack`. */
	edit(input: { changeId: string; ops: TableOp[]; client?: Client; source?: unknown }): OwnCommit<WireEditResult> {
		const { ops, client, source } = input;
		const changeId = requireId(input.changeId);
		if (!Array.isArray(ops) || ops.length === 0) throw new DocumentError("invalid_request", "An edit needs at least one operation");
		this.#turnOf("owner");
		return this.step(() => {
			const commit = this.#write((engine) => engine.edit({ changeId, author: OWNER, ops, ...(client && { client }) }));
			this.#changed(commit.touched, OWNER, source);
			return commit;
		});
	}
	/** Undo and redo of the owner. */
	reverse(input: { changeId: string; target: string; client?: Client; source?: unknown }): OwnCommit<UndoResult> {
		const { target, client, source } = input;
		const changeId = requireId(input.changeId);
		if (this.storage.getRecord("change", target)) throw new DocumentError("invalid_operation", "The change of an agent is reverted in the list of changes");
		this.#turnOf("owner");
		return this.step(() => {
			const commit = this.#write((engine) => engine.reverse({ changeId, author: OWNER, target, ...(client && { client }) }));
			this.#changed(commit.touched, OWNER, source);
			return commit;
		});
	}

	// ------------------------------------------------------------------ pages of rows

	#rowExists(rowId: RowId): boolean {
		return this.#engine.resolve([addressOfPlace({ kind: "row", rowId })])[`row:${rowId}`]?.state === "attached";
	}
	/** Accepts live rows and deleted rows whose page has not been purged yet (decision 8). */
	#requirePage(rowId: RowId): void {
		if (placeOfAddress(`row:${rowId}`)?.kind !== "row" || !this.#engine.hasRow(rowId)) throw new DocumentError("not_found", "The row does not exist any more");
	}
	/** What a client with `vector` lacks. A row without a page has an empty one. */
	pageContent(rowId: RowId, vector?: Uint8Array): Uint8Array {
		this.#requirePage(rowId);
		return vector ? this.#pages.missing(rowId, vector) : new Uint8Array();
	}
	applyPageUpdate(rowId: RowId, update: Uint8Array, source?: unknown): void {
		this.#turnOf("owner");
		this.step(() => {
			this.#requirePage(rowId);
			const had = this.#pages.hasContent(rowId);
			this.#pages.apply(rowId, update, source);
			const has = this.#pages.hasContent(rowId);
			const now = this.now();
			let touched: Touched | undefined;
			if (had !== has || now - (this.#pageEditedAt.get(rowId) ?? Number.NEGATIVE_INFINITY) >= PAGE_EDIT_MS) {
				touched = this.#write((engine) => engine.pageChanged({ rowId, hasPage: has, author: OWNER, at: now }));
				this.#pageEditedAt.set(rowId, now);
			}
			if (touched) this.queue.push({ type: "table", touched });
			this.queue.push(...this.#pages.events());
			this.meta.seq++;
			this.#unmeasured++;
			this.edited(OWNER, now);
		});
	}

	/** The page of a row at a version, as a Yjs document; undefined when it had none. */
	pageOfVersion(versionId: string, rowId: RowId): Uint8Array | undefined {
		if (!this.#engine.openVersion(versionId).rowMessages([rowId])[0]!.row) throw new DocumentError("not_found", "This version does not have the row");
		return this.#pages.stateAt(versionId, rowId);
	}

	// ------------------------------------------------------------------ agents

	/**
	 * An edit of an agent, its record, and its replies, all or nothing. `write` calls the engine once, with the fields of `by`: `editTable`,
	 * `transact`, and the like. `report` gets its result, and returns undefined when nothing was changed. A repeated `changeId` gives the first
	 * result, and changes nothing more.
	 */
	protected agentStep<T>(by: AgentCall, write: (engine: TableEngine, change: { changeId: string; author: Author; turnId: string }) => Commit<T>, report: (result: T) => AgentReport | undefined): T {
		const agent = requireAgent(by.agent);
		const changeId = requireId(by.changeId);
		const author: Author = { kind: "agent", agent };
		const { turnId } = by;
		return this.step(() => {
			const before = structuredClone(this.meta);
			let result!: T;
			let told: AgentReport | undefined;
			const rollback = Symbol("rollback");
			try {
				this.storage.transaction(() => {
					this.versionBefore(`${actorKey(author)}:${turnId}`, this.meta.updatedAt);
					const commit = this.#write((engine) => write(engine, { changeId, author, turnId }));
					result = commit.result;
					told = report(result);
					if (!commit.touched) {
						this.meta = before;
						this.queue = [];
						throw rollback;
					}
					if (!told) throw new Error(`change ${changeId} wrote something, but nobody can tell what`);
					this.meta.lastAgent = agent;
					this.#changed(commit.touched, author);
					this.recordChange({ changeId, agent, turnId }, { summary: told.summary, output: told.output, anchors: this.#anchorsOf(changeId) });
					if (told) this.scriptReplies({ agent, changeId, ...(told.replies && { replies: told.replies }) });
				});
			} catch (error) {
				if (error !== rollback) throw error;
				this.#pages.forget();
				if (told) this.scriptReplies({ agent, changeId, ...(told.replies && { replies: told.replies }) });
			}
			return result;
		});
	}
	/** Places that are still there. */
	#anchorsOf(changeId: string): DocAnchor[] {
		return Object.values(this.#engine.resolve(this.#engine.placesOf(changeId, ANCHORS))).flatMap((place) =>
			place.state === "attached" ? [tableAnchor(placeOfAddress(place.address)!, { quote: place.excerpt, label: place.label })] : [],
		);
	}
	editRows(input: AgentCall & { request: AgentEditRowsRequest }): AgentEditRowsResult {
		const { request, ...by } = input;
		if (this.meta.agentWrites === "review" || this.#proposals.answered(by.changeId)) {
			const result = this.runScript({ ...by, summary: rowsSummary(request) }, (table) => ({
				output: JSON.stringify(table.editRows(request.edits, { createOptions: request.createOptions ?? false })),
			}));
			if (!result.ok) {
				if (result.refusal.part === "rows") return { ok: false, refused: result.refusal.refused };
				throw new DocumentError("invalid_request", "Invalid row edit");
			}
			return { ok: true, changeId: by.changeId, ...JSON.parse(result.output), proposed: result.proposed, proposals: result.proposals };
		}
		return this.agentStep(
			by,
			(engine, change) => engine.editRows({ ...change, request }),
			(result) => (result.ok ? { summary: rowsSummary(request), output: JSON.stringify(result) } : undefined),
		);
	}
	editSchema(input: AgentCall & { edits: AgentSchemaEdit[] }): AgentSchemaResult {
		const { edits, ...by } = input;
		if (this.meta.agentWrites === "review" || this.#proposals.answered(by.changeId)) {
			const result = this.runScript({ ...by, summary: schemaSummary(edits) }, (table) => ({
				output: JSON.stringify({ created: table.editSchema(edits) }),
			}));
			if (!result.ok) {
				if (result.refusal.part === "schema") return { ok: false, ...result.refusal };
				throw new DocumentError("invalid_request", "Invalid column or view edit");
			}
			return { ok: true, changeId: by.changeId, ...JSON.parse(result.output), proposed: result.proposed, proposals: result.proposals };
		}
		return this.agentStep(
			by,
			(engine, change) => engine.editSchema({ ...change, edits }),
			(result) => (result.ok ? { summary: schemaSummary(edits), output: JSON.stringify(result) } : undefined),
		);
	}

	/**
	 * Runs a script inside one change: its writes, its record, its output, and its replies are stored together or not at all. A write that
	 * the engine refuses is the outcome. What the script throws itself, a refused reply, and an output that is too long come out as errors.
	 * Open queries go on in all these cases, because everything that can fail does so inside `transact`.
	 */
	runScript(input: AgentCall & { expectedRevision?: number; dryRun?: boolean; timeZone?: string; summary?: string }, script: TableScript): ScriptOutcome {
		const { turnId, expectedRevision, dryRun = false } = input;
		const agent = requireAgent(input.agent);
		const changeId = requireId(input.changeId);
		if (changeId.length > SCRIPT_ID_CHARS) throw new DocumentError("invalid_request", `The id of a script has at most ${SCRIPT_ID_CHARS} characters`);
		const timeZone = requireZone(input.timeZone ?? this.#timeZone);
		const said = requireSummary(input.summary);
		const author: Author = { kind: "agent", agent };
		const known = !dryRun && this.#engine.change(changeId) !== undefined;
		const prior = !dryRun && this.#proposals.answered(changeId);
		if (prior)
			return {
				ok: true,
				output: prior.output,
				revision: this.#engine.revision,
				repeated: true,
				proposed: true,
				proposals: prior.proposals,
			};
		if (!known && this.meta.agentWrites === "review") return this.#reviewScript({ ...input, agent, changeId }, script, timeZone);
		// Before the transaction, in which the engine may only be asked by the script.
		const comments = known ? [] : this.scriptComments(agent);
		const actor = `${actorKey(author)}:${turnId}`;
		return this.step(() => {
			const before = structuredClone(this.meta);
			let outcome!: ScriptOutcome;
			let deferredReplies: { threadId: string; text: string }[] | undefined;
			const rollback = Symbol("rollback");
			try {
				this.storage.transaction(() => {
					// Record the prior editor's snapshot inside the savepoint so failed, refused, or read-only scripts leave no entry.
					if (!known && !dryRun) this.versionBefore(actor, this.meta.updatedAt);
					let scriptRepliesList: { threadId: string; text: string }[] | undefined;
					const { result, touched } = this.#write((engine) =>
						engine.transact({ changeId, author, turnId, dryRun, ...(expectedRevision !== undefined && { expectedRevision }) }, (table) => {
							const value = script(scriptTable(table, { revision: engine.revision, timeZone, comments }));
							const output = requireOutput(value?.output);
							scriptRepliesList = value.replies;
							this.scriptReplies({ agent, changeId, ...(value.replies && { replies: value.replies }) });
							return { output };
						}),
					);
					const { revision } = result;
					if (!result.ok || dryRun) {
						// The engine took back what is stored; roll back the savepoint so any pre-script version is also undone.
						this.meta = before;
						this.queue = [];
						if (result.ok) outcome = { ok: true, output: result.value.output, revision };
						else {
							const { ok: _ok, revision: _revision, ...refusal } = result;
							// The refusal of an old revision has a revision of its own, which is the same.
							outcome = { ok: false, refusal: (refusal.part === "revision" ? { ...refusal, revision } : refusal) as Refusal, revision };
						}
						throw rollback;
					}
					if (known) {
						const output: unknown = result.value?.output;
						if (typeof output !== "string") throw new DocumentError("invalid_request", "This id belongs to a change that was no script");
						const change = this.answered(changeId)?.change;
						outcome = { ok: true, output, revision, ...(change && { change }), repeated: true };
						return;
					}
					const { output } = result.value;
					if (!touched) {
						// A read-only script leaves no version snapshot; re-apply its thread replies after rolling back the savepoint.
						deferredReplies = scriptRepliesList;
						this.meta = before;
						this.queue = [];
						outcome = { ok: true, output, revision };
						throw rollback;
					}
					this.meta.lastAgent = agent;
					this.#changed(touched, author);
					const { change } = this.recordChange({ changeId, agent, turnId }, { summary: said ?? scriptSummary(touched, this.#engine.columnsOf(touched)), output, anchors: this.#anchorsOf(changeId) });
					// Snapshot the script's change immediately so History attributes it to the agent right away.
					this.versionNow(actor);
					outcome = { ok: true, output, revision, change };
				});
			} catch (error) {
				if (error !== rollback) throw error;
				this.#pages.forget();
				if (deferredReplies?.length) this.scriptReplies({ agent, changeId, replies: deferredReplies });
			}
			return outcome;
		});
	}

	// ------------------------------------------------------------------ what the shared half asks

	protected override resolve(anchor: DocAnchor): AnchorResolution {
		const place = placeOfAnchor(anchor);
		if (!place) return { state: "detached" };
		const address = addressOfPlace(place);
		return this.#engine.resolve([address])[address]!;
	}
	protected override deletedOf(range: TableRangeIds) {
		return this.#engine.deletedOf(range);
	}
	protected override changeSettled(change: StoredChange): void {
		this.#pages.forgetUndo(change.id);
		if (change.status !== "kept") return;
		const { touched } = this.#write((engine) => engine.keep(change.id));
		if (touched) this.queue.push({ type: "table", touched });
	}
	/** An accepted proposal is settled from the start, so what takes back its pages is still there. */
	protected override changeForgotten(id: string): void {
		this.#pages.forgetUndo(id);
	}
	/** Cells and pages that somebody changed since stay as they are. Refused only when nothing at all can be taken back. */
	protected override prepareRevert(change: StoredChange): () => RevertKept {
		return () => {
			const { result, touched, kept = { rows: 0, cells: 0, other: 0 } } = this.#write((engine) => engine.reverse({ changeId: newId("rev"), author: OWNER, target: change.id }));
			// A row that the change added and that is still there was kept as it is, with its page.
			const pages = this.#pages.revert(change.id, (rowId) => this.#rowExists(rowId) && !this.#engine.added(change.id, rowId));
			if (result.undone + pages.undone.length === 0 && result.refused.length + pages.refused.length > 0) {
				const conflicts = [
					...result.refused.flatMap(({ rowId, columnId, current }): Conflict[] =>
						rowId === undefined ? [] : [{ address: addressOfPlace(columnId === undefined ? { kind: "row", rowId } : { kind: "cell", rowId, columnId }), current: current ?? null }],
					),
					...pages.refused.map(({ rowId, detail }): Conflict => ({ address: `row:${rowId}`, current: detail })),
				];
				throw DocumentError.conflict("The content this change wrote has been changed since", conflicts.slice(0, ANCHORS));
			}
			this.#changed(touched, OWNER);
			this.#pagesWritten(pages.undone);
			if (!touched) this.edited(OWNER, this.now());
			return { ...kept, pages: pages.refused.length };
		};
	}
	/** Only what differs is written, as new edits. What was before is in the version that is recorded right before this. */
	protected override prepareRestore(versionId: string): () => void {
		if (!this.versions().some((version) => version.id === versionId)) throw new DocumentError("not_found", "This version does not exist any more");
		// Read the target now, before the pre-restore snapshot can thin history; it stays pinned during the step.
		const seq = this.#engine.versionSeq(versionId);
		this.#engine.openVersion(versionId);
		return () => {
			const { touched } = this.#write((engine) => engine.restoreVersion({ changeId: newId("res"), author: OWNER, versionId, seq }));
			this.#changed(touched, OWNER);
			// After the rows, so that those that came back get their pages.
			this.#pagesWritten(this.#pages.restore(versionId, (rowId) => this.#rowExists(rowId)));
		};
	}
	#pagesWritten(rowIds: readonly RowId[]): void {
		for (const rowId of rowIds) {
			const touched = this.#write((engine) => engine.pageChanged({ rowId, hasPage: this.#pages.hasContent(rowId), author: OWNER }));
			if (touched) this.queue.push({ type: "table", touched });
		}
		this.queue.push(...this.#pages.events());
	}
	/** Rows that nothing can bring back take their pages along. */
	#dropPurgedPages(): void {
		for (const rowId of this.#engine.purgedOf(this.#pages.rowIds())) this.#pages.delete(rowId);
	}
	#versionIds(): string[] {
		return this.#engine.versions().map((version) => version.id);
	}
	/** `all`: the versions before any of them was deleted, the oldest first. */
	#forgetPages(gone: readonly string[], all: readonly string[]): void {
		const left = [...all];
		for (const id of gone) {
			const at = left.indexOf(id);
			this.#pages.versionGone(id, left[at - 1]);
			left.splice(at, 1);
		}
	}
	protected override versions(): StoredVersion[] {
		return this.#engine.versions().map(withAuthors);
	}
	protected override recordVersion({ id, kind, name, summary, createdAt }: NewVersion): StoredVersion {
		const clean = cleanVersionSummary(summary);
		return withAuthors(this.#engine.recordVersion({ id, kind, at: createdAt, ...(name !== undefined && { name }), ...(clean !== undefined && { summary: clean }) }));
	}
	protected override protectedVersionIds(): ReadonlySet<string> {
		return this.#engine.protectedVersionIds();
	}
	protected override renameVersion({ name: _name, ...version }: StoredVersion, name: string | null): DocumentVersion {
		this.#engine.renameVersion(version.id, name);
		return name === null ? version : { ...version, name };
	}
	protected override dropVersions(ids: string[]): void {
		const all = this.#versionIds();
		for (const id of ids) this.#engine.deleteVersion(id);
		this.#forgetPages(ids, all);
		this.queue.push({ type: "table.versions_gone", ids });
	}

	// ------------------------------------------------------------------ history

	/** Keeps the history within its size. Call it now and then, when nobody waits. True: there is more to do. */
	maintain(): boolean {
		// First, because the list grows by count, whatever the size of the history, and every window starts with all of it.
		if (this.settledUncounted) this.step(() => this.forgetSettledChanges());
		if (this.#unmeasured < MEASURE_EVERY) return false;
		const pageBytes = this.#pages.pastBytes;
		if (pageBytes <= PAGE_HISTORY_BYTES && this.#engine.historyBytes() + pageBytes <= HISTORY_BYTES) {
			this.#unmeasured = 0;
			return false;
		}
		return this.step(() => {
			// Named versions, versions that a revert still needs, and the newest one never go.
			const dropped: string[] = [];
			while (this.#pages.pastBytes > PAGE_HISTORY_BYTES) {
				const id = droppableVersions(this.#engine.versions(), this.protectedVersionIds())[0]?.id;
				if (id === undefined) break;
				const all = this.#versionIds();
				this.#write((engine) => engine.deleteVersion(id));
				this.#forgetPages([id], all);
				dropped.push(id);
			}
			const all = this.#versionIds();
			const budget = HISTORY_BYTES - Math.min(this.#pages.pastBytes, PAGE_HISTORY_BYTES);
			const { more, expired, droppedVersions } = this.#write((engine) => engine.trimHistory(budget));
			this.#forgetPages(droppedVersions, all);
			dropped.push(...droppedVersions);
			const gone = new Set(expired);
			for (const change of this.storedChanges()) {
				if (!gone.has(change.id) || !change.revertible) continue;
				this.#pages.forgetUndo(change.id);
				this.expireChange(change);
			}
			this.forgetSettledChanges();
			this.#dropPurgedPages();
			if (dropped.length > 0) this.queue.push({ type: "table.versions_gone", ids: dropped });
			if (!more) this.#unmeasured = 0;
			return more;
		});
	}
}

const withAuthors = (version: DocumentVersion): DocumentVersion => (version.authors.length > 0 ? version : { ...version, authors: [OWNER] });
const counted = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

function rowsSummary({ edits }: AgentEditRowsRequest): string {
	const count = (key: "insert" | "update" | "delete" | "page") => edits.filter((edit) => key in edit && !(key === "page" && "insert" in edit)).length;
	const parts = [
		[count("insert"), "Added", "row"],
		[count("update"), "Changed", "row"],
		[count("delete"), "Deleted", "row"],
		[count("page"), "Edited", "page"],
	] as const;
	return parts.filter(([n]) => n > 0).map(([n, verb, what], i) => `${i === 0 ? verb : verb.toLowerCase()} ${counted(n, what)}`).join(", ");
}
function schemaSummary(edits: readonly AgentSchemaEdit[]): string {
	const [first] = edits;
	if (edits.length !== 1 || !first) return `Made ${counted(edits.length, "change")} to columns and views`;
	const what = "column" in first ? first.column : "view" in first ? first.view : first.name;
	return `${first.op.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase())}: ${what}`;
}
