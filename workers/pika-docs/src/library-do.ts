/** The list of one owner's documents. It makes sure that creating, trashing, restoring, and deleting finish, also after a failure in between. */
import { DurableObject } from "cloudflare:workers";
import {
	DOCUMENT_LIMITS as LIMITS,
	DocumentError,
	type DocumentFolder,
	type DocumentGraph,
	type DocumentLinks,
	type DocumentMatch,
	type DocumentQuery,
	type DocumentSummary,
	newId,
	normalizeFolder,
} from "@pika/documents";
import type { DocumentObject } from "./document-do.ts";
import { EarliestAlarm } from "./earliest-alarm.ts";
import type { Env } from "./env.ts";
import { LinkIndex } from "./link-index.ts";
import { documentName } from "./names.ts";
import type { References } from "./references.ts";
import { type Result, toResult, unwrap } from "./result.ts";

const RETRY_MS = 60_000;
const ABANDONED_MS = 60 * 60_000;
/** Documents from before the index of links are asked for theirs, a few at a time. */
const BACKFILL_BATCH = 10;
const BACKFILL_PAUSE_MS = 2_000;
/** Until one that did not answer is asked again, doubled each time. */
const BACKFILL_RETRY_MS = 10 * 60_000;
const BACKFILL_MAX_RETRY_MS = 24 * 60 * 60_000;

/** Takes `inFolder`. A range, because LIKE takes some letters for others; "0" is the character after "/". */
const IN_FOLDER = "(folder = ? OR (folder >= ? AND folder < ?))";
const inFolder = (folder: string) => [folder, `${folder}/`, `${folder}0`];

/** Soft-deleted documents stay in Trash for 30 days before permanent purge. */
export const DOCUMENT_TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type TrashedDocumentSummary = DocumentSummary & { trashedAt: number; purgeAt: number };

type Row = {
	id: string;
	state: "creating" | "ready" | "trashing" | "trashed" | "restoring" | "deleting";
	summary: string;
	folder: string;
	trashed_at: number | null;
	transition_at: number | null;
	changed_at: number;
};
type LibraryDocumentCalls = Pick<DocumentObject, "disconnect" | "purge" | "markTrashed" | "markRestored" | "tellReferences">;

export interface LibraryAnswer {
	stored: boolean;
	refsHash?: string;
}

/** The document does not know its folder, so its summary never has it. */
const summaryOf = ({ summary, folder }: Pick<Row, "summary" | "folder">): DocumentSummary => ({ ...(JSON.parse(summary) as DocumentSummary), ...(folder && { folder }) });

export abstract class LibraryObject extends DurableObject<Env> {
	readonly #alarm = new EarliestAlarm(this.ctx.storage);
	readonly #links = new LinkIndex(this.ctx.storage.sql);
	#maintainedAt = 0;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS documents (
				id TEXT PRIMARY KEY, uid TEXT NOT NULL, request TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
				title TEXT NOT NULL, updated_at INTEGER NOT NULL, changed_at INTEGER NOT NULL, summary TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS live (id TEXT PRIMARY KEY, until INTEGER NOT NULL);
			CREATE INDEX IF NOT EXISTS documents_by_time ON documents (state, updated_at DESC, id);
		`);
		const columns = ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(documents)").toArray();
		if (!columns.some((col) => col.name === "trashed_at")) {
			ctx.storage.sql.exec("ALTER TABLE documents ADD COLUMN trashed_at INTEGER");
		}
		if (!columns.some((col) => col.name === "transition_at")) {
			ctx.storage.sql.exec("ALTER TABLE documents ADD COLUMN transition_at INTEGER");
		}
		ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS documents_by_trashed ON documents (state, trashed_at DESC, id)");
		if (!columns.some((col) => col.name === "folder")) {
			ctx.storage.sql.exec("ALTER TABLE documents ADD COLUMN folder TEXT NOT NULL DEFAULT ''");
		}
		if (!columns.some((col) => col.name === "refs_indexed")) {
			ctx.storage.sql.exec("ALTER TABLE documents ADD COLUMN refs_indexed INTEGER NOT NULL DEFAULT 0");
			// Only text has links of its own.
			ctx.storage.sql.exec("UPDATE documents SET refs_indexed = 1 WHERE json_extract(summary, '$.type') <> 'text'");
		}
		if (!columns.some((col) => col.name === "refs_tries")) {
			ctx.storage.sql.exec("ALTER TABLE documents ADD COLUMN refs_tries INTEGER NOT NULL DEFAULT 0");
		}
		if (!columns.some((col) => col.name === "refs_next_at")) {
			ctx.storage.sql.exec("ALTER TABLE documents ADD COLUMN refs_next_at INTEGER NOT NULL DEFAULT 0");
		}
		ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS documents_by_backfill ON documents (state, refs_next_at, id) WHERE refs_indexed = 0");
		this.#links.createTables();
		this.#wakeForBackfill();
	}
	get #sql(): SqlStorage {
		return this.ctx.storage.sql;
	}
	#row(id: string): Row | undefined {
		return this.#sql.exec<Row>("SELECT id, state, summary, folder, trashed_at, transition_at, changed_at FROM documents WHERE id = ?", id).toArray()[0];
	}
	async #document(uid: string, id: string): Promise<LibraryDocumentCalls> {
		const stub: unknown = this.env.DOCUMENT_DO.getByName(await documentName(uid, id));
		return stub as LibraryDocumentCalls;
	}

	/** Returns the id for this request: the same one when it is repeated. */
	reserve(uid: string, request: string): Promise<Result<string>> {
		return toResult(async () => {
			const [known] = this.#sql.exec<{ id: string; state: string }>("SELECT id, state FROM documents WHERE request = ?", request).toArray();
			if (known?.state === "deleting" || known?.state === "trashed" || known?.state === "trashing" || known?.state === "restoring") {
				throw new DocumentError("deleted", known.state === "deleting" ? "This document was deleted" : "This document is in Trash");
			}
			if (known) return known.id;
			if (this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM documents").one().n >= LIMITS.documentsPerOwner) {
				throw new DocumentError("too_large", `There are at most ${LIMITS.documentsPerOwner} documents; delete some first`, { limit: LIMITS.documentsPerOwner });
			}
			const id = newId("doc");
			this.#sql.exec(
				"INSERT INTO documents (id, uid, request, state, title, updated_at, changed_at, summary, trashed_at) VALUES (?, ?, ?, 'creating', '', 0, ?, '{}', NULL)",
				id,
				uid,
				request,
				Date.now(),
			);
			await this.#wakeAt(Date.now() + ABANDONED_MS);
			return id;
		});
	}

	/**
	 * Called when a document exists and whenever its summary changed. Never resurrects a trashed or deleting row. `references` come along
	 * when they changed. The answer says whether anything was stored, and which references: an older library takes the summary
	 * alone and answers nothing.
	 */
	update(summary: DocumentSummary, references?: References): LibraryAnswer {
		const stored = this.#store(summary, references, ["creating", "ready"]);
		return { stored, ...(stored && references && { refsHash: references.refsHash }) };
	}
	/** Makes the row `ready` with what its document says, all at once. False when it is in none of the states `from`. */
	#store(summary: DocumentSummary, references: References | undefined, from: readonly Row["state"][]): boolean {
		const stored = this.ctx.storage.transactionSync(() => {
			const [known] = this.#sql.exec<{ state: Row["state"]; title: string }>("SELECT state, title FROM documents WHERE id = ?", summary.id).toArray();
			if (!known || !from.includes(known.state)) return false;
			this.#links.renamed(summary.id, known.title, summary.title);
			if (references) this.#links.replace(summary.id, references);
			this.#sql.exec(
				`UPDATE documents SET state = 'ready', trashed_at = NULL, transition_at = NULL, title = ?, updated_at = ?, changed_at = ?, summary = ?,
				 refs_indexed = MAX(refs_indexed, ?) WHERE id = ?`,
				summary.title,
				summary.updatedAt,
				Date.now(),
				JSON.stringify(summary),
				references || summary.type !== "text" ? 1 : 0,
				summary.id,
			);
			return true;
		});
		if (stored && !references && summary.type === "text") this.#wakeForBackfill();
		return stored;
	}

	list(input: DocumentQuery): Promise<Result<{ items: DocumentSummary[]; next?: string }>> {
		return toResult(() => {
			const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50) || 50, 1), 200);
			const [time, after] = input.cursor ? input.cursor.split("~") : [];
			if (input.cursor && (!/^\d+$/.test(time ?? "") || !after)) throw new DocumentError("invalid_request", "Malformed cursor");
			const pattern = `%${(input.query ?? "").trim().replace(/[\\%_]/g, "\\$&")}%`;
			const folder = input.folder === undefined ? undefined : normalizeFolder(input.folder);
			const tag = input.tag?.trim().replace(/^#/, "").toLowerCase();
			const rows = this.#sql
				.exec<{ id: string; updated_at: number; summary: string; folder: string }>(
					`SELECT id, updated_at, summary, folder FROM documents
					 WHERE state = 'ready' AND title LIKE ? ESCAPE '\\' AND (updated_at < ? OR (updated_at = ? AND id > ?))
					 ${folder === undefined ? "" : folder === "" ? "AND folder = ''" : `AND ${IN_FOLDER}`}
					 ${tag ? "AND id IN (SELECT doc_id FROM document_tags WHERE tag = ?)" : ""}
					 ORDER BY updated_at DESC, id LIMIT ?`,
					pattern,
					time ? Number(time) : Number.MAX_SAFE_INTEGER,
					time ? Number(time) : Number.MAX_SAFE_INTEGER,
					after ?? "",
					...(folder ? inFolder(folder) : []),
					...(tag ? [tag] : []),
					limit + 1,
				)
				.toArray();
			const page = rows.slice(0, limit);
			const last = page.at(-1);
			return { items: page.map(summaryOf), ...(last && rows.length > limit && { next: `${last.updated_at}~${last.id}` }) };
		});
	}

	listTrash(input: { query?: string; cursor?: string; limit?: number }): Promise<Result<{ items: TrashedDocumentSummary[]; next?: string }>> {
		return toResult(() => {
			const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50) || 50, 1), 200);
			const [time, after] = input.cursor ? input.cursor.split("~") : [];
			if (input.cursor && (!/^\d+$/.test(time ?? "") || !after)) throw new DocumentError("invalid_request", "Malformed cursor");
			const pattern = `%${(input.query ?? "").trim().replace(/[\\%_]/g, "\\$&")}%`;
			const rows = this.#sql
				.exec<{ id: string; trashed_at: number; summary: string; folder: string }>(
					`SELECT id, COALESCE(trashed_at, changed_at) AS trashed_at, summary, folder FROM documents
					 WHERE state = 'trashed' AND title LIKE ? ESCAPE '\\' AND (COALESCE(trashed_at, changed_at) < ? OR (COALESCE(trashed_at, changed_at) = ? AND id > ?))
					 ORDER BY COALESCE(trashed_at, changed_at) DESC, id ASC LIMIT ?`,
					pattern,
					time ? Number(time) : Number.MAX_SAFE_INTEGER,
					time ? Number(time) : Number.MAX_SAFE_INTEGER,
					after ?? "",
					limit + 1,
				)
				.toArray();
			const page = rows.slice(0, limit);
			const last = page.at(-1);
			return {
				items: page.map((row) => {
					const trashedAt = row.trashed_at;
					return { ...summaryOf(row), trashedAt, purgeAt: trashedAt + DOCUMENT_TRASH_RETENTION_MS };
				}),
				...(last && rows.length > limit && { next: `${last.trashed_at}~${last.id}` }),
			};
		});
	}

	setFolder(id: string, path: unknown): Promise<Result<{ id: string; folder: string }>> {
		return toResult(() => {
			const folder = normalizeFolder(path);
			if (this.#row(id)?.state !== "ready") throw new DocumentError("not_found", "The document does not exist");
			this.#sql.exec("UPDATE documents SET folder = ? WHERE id = ?", folder, id);
			return { id, folder };
		});
	}
	listFolders(): DocumentFolder[] {
		return this.#sql
			.exec<{ path: string; count: number }>("SELECT folder AS path, COUNT(*) AS count FROM documents WHERE state = 'ready' AND folder <> '' GROUP BY folder ORDER BY folder")
			.toArray();
	}
	/** Documents in Trash move along, so that one that comes back does not bring the old folder with it. They are not counted. */
	renameFolder(from: unknown, to: unknown): Promise<Result<{ updated: number }>> {
		return toResult(() =>
			this.ctx.storage.transactionSync(() => {
				const [old, now] = [normalizeFolder(from), normalizeFolder(to)];
				if (old === "") throw new DocumentError("invalid_request", "The root has no name to change");
				const rows = this.#sql
					.exec<{ id: string; state: Row["state"]; folder: string }>(`SELECT id, state, folder FROM documents WHERE ${IN_FOLDER}`, ...inFolder(old))
					.toArray();
				// Before anything is written: a folder below can become too deep.
				const moved = new Map(rows.map(({ folder }) => [folder, normalizeFolder(now + folder.slice(old.length))]));
				for (const { id, folder } of rows) this.#sql.exec("UPDATE documents SET folder = ? WHERE id = ?", moved.get(folder)!, id);
				return { updated: rows.filter(({ state }) => state === "ready").length };
			}),
		);
	}

	resolve(title: string): DocumentMatch[] {
		return this.#links.resolve(title);
	}
	links(id: string, depth?: 1 | 2): Promise<Result<DocumentLinks>> {
		return toResult(() => this.#links.links(id, depth));
	}
	graph(): DocumentGraph {
		return this.#links.graph(this.listFolders(), this.#nextBackfill() !== undefined);
	}

	/** A client connects to this document. The connection ends before `until`. */
	connected(id: string, until: number): void {
		this.#sql.exec("DELETE FROM live WHERE until <= ?", Date.now());
		this.#sql.exec("INSERT INTO live VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET until = MAX(until, excluded.until)", id, until);
	}
	/** Closes all live connections. Their clients connect again, which the edge allows only to those still signed in. */
	async disconnectAll(uid: string): Promise<void> {
		const open = this.#sql.exec<{ id: string }>("SELECT id FROM live WHERE until > ?", Date.now()).toArray();
		const closed = await Promise.allSettled(open.map(async ({ id }) => (await this.#document(uid, id)).disconnect()));
		const failed = closed.find((result) => result.status === "rejected");
		if (failed) throw failed.reason;
	}

	/**
	 * Advances a fenced `trashing` row to `trashed` by marking the document.
	 * Idempotent: a lost reply after `markTrashed` committed converges here
	 * on retry/alarm because `markTrashed` itself is idempotent.
	 */
	async #settleTrashing(uid: string, id: string, trashedAt: number): Promise<void> {
		let marked: Result<null>;
		try {
			marked = await (await this.#document(uid, id)).markTrashed(trashedAt);
		} catch {
			throw new DocumentError("unavailable", "Could not mark the document as trashed; it will retry");
		}
		if (!marked.ok) {
			if (marked.error === "not_found") {
				this.#sql.exec("UPDATE documents SET state = 'deleting', title = '', summary = '{}', trashed_at = NULL, transition_at = NULL, changed_at = ? WHERE id = ? AND state = 'trashing'", Date.now(), id);
				await this.#wakeAt(Date.now() + RETRY_MS);
				await this.#purge(uid, id);
				return;
			}
			unwrap(marked);
		}
		this.#sql.exec("UPDATE documents SET state = 'trashed', transition_at = NULL, changed_at = ? WHERE id = ? AND state = 'trashing'", Date.now(), id);
	}

	/** Moves an active document to Trash (30-day soft delete). Idempotent for already-trashed or deleted documents. */
	trash(uid: string, id: string): Promise<Result<null>> {
		return toResult(async () => {
			const row = this.#row(id);
			if (!row || row.state === "deleting" || row.state === "trashed") return null;
			if (row.state === "creating") {
				this.#sql.exec("UPDATE documents SET state = 'deleting', title = '', summary = '{}', trashed_at = NULL, transition_at = NULL, changed_at = ? WHERE id = ?", Date.now(), id);
				await this.#wakeAt(Date.now() + RETRY_MS);
				await this.#purge(uid, id);
				return null;
			}
			const now = Date.now();
			if (row.state === "trashing") {
				const trashedAt = row.trashed_at ?? row.transition_at ?? now;
				await this.#settleTrashing(uid, id, trashedAt);
				await this.#wakeAt(trashedAt + DOCUMENT_TRASH_RETENTION_MS);
				return null;
			}
			if (row.state === "restoring") throw new DocumentError("conflict", "This document is being restored");
			// Fence FIRST: persist `trashing` + arm the retry alarm BEFORE the
			// cross-DO RPC so a crash/lost reply can never leave LibraryDO
			// believing `ready` while DocumentDO is trashed (or vice versa).
			this.#sql.exec("UPDATE documents SET state = 'trashing', trashed_at = ?, transition_at = ?, changed_at = ? WHERE id = ? AND state = 'ready'", now, now, now, id);
			await this.#wakeAt(now + RETRY_MS);
			await this.#settleTrashing(uid, id, now);
			await this.#wakeAt(now + DOCUMENT_TRASH_RETENTION_MS);
			return null;
		});
	}

	/**
	 * Advances a fenced `restoring` row to `ready` by restoring the document.
	 * Idempotent: `markRestored` on an already-active document is a no-op
	 * summary read, so a lost reply converges here on retry/alarm.
	 */
	async #settleRestoring(uid: string, id: string): Promise<DocumentSummary> {
		let restored: DocumentSummary;
		let references: References | undefined;
		try {
			const answer = await (await this.#document(uid, id)).markRestored();
			restored = unwrap(answer);
			references = answer.references;
		} catch (error) {
			if (error instanceof DocumentError && error.code === "not_found") throw error;
			throw new DocumentError("unavailable", "Could not restore the document; it will retry");
		}
		const current = this.#row(id);
		if (!current || current.state === "deleting") {
			throw new DocumentError("deleted", "This document was permanently deleted");
		}
		this.#store(restored, references, ["restoring"]);
		return { ...restored, ...(current.folder && { folder: current.folder }) };
	}

	/** Restores a trashed document back to active state. Idempotent when already active. */
	restore(uid: string, id: string): Promise<Result<DocumentSummary>> {
		return toResult(async () => {
			const row = this.#row(id);
			if (!row || row.state === "creating") throw new DocumentError("not_found", "The document does not exist");
			if (row.state === "deleting") throw new DocumentError("deleted", "This document was permanently deleted");
			if (row.state === "ready") return summaryOf(row);
			if (row.state === "trashing") throw new DocumentError("conflict", "This document is being moved to Trash");
			const now = Date.now();
			if (row.state === "trashed") {
				// Fence FIRST: persist `restoring` + arm the retry alarm BEFORE
				// the cross-DO RPC. `restoring` rows are excluded from expiry
				// purge, so a lost reply can never purge a restored document.
				this.#sql.exec("UPDATE documents SET state = 'restoring', transition_at = ?, changed_at = ? WHERE id = ? AND state = 'trashed'", now, now, id);
				await this.#wakeAt(now + RETRY_MS);
			}
			return this.#settleRestoring(uid, id);
		});
	}

	/** Permanently hides and purges the document (SQLite + R2). If interrupted, the alarm retries until done. */
	delete(uid: string, id: string, options?: { requireTrashed?: boolean; expectedTrashedAt?: number }): Promise<Result<null>> {
		return toResult(async () => {
			const row = this.#row(id);
			if (!row) {
				if (options?.requireTrashed) throw new DocumentError("not_found", "The document does not exist");
				return null;
			}
			const expectedTrashedAt = options?.expectedTrashedAt;
			if (expectedTrashedAt !== undefined && (row.state !== "trashed" || (row.trashed_at ?? row.changed_at) !== expectedTrashedAt)) {
				throw new DocumentError("conflict", "This document changed in Trash; refresh the list and try again");
			}
			if (options?.requireTrashed && row.state !== "trashed" && row.state !== "trashing" && row.state !== "deleting") {
				throw new DocumentError("conflict", "Move the document to Trash before permanently purging, or pass ?permanent=1");
			}
			// The expected trashedAt is part of the UPDATE condition itself, so the stale check and the fence commit
			// together even if a future refactor adds an await between reading the row and writing it.
			if (expectedTrashedAt === undefined) {
				this.#sql.exec("UPDATE documents SET state = 'deleting', title = '', summary = '{}', trashed_at = NULL, transition_at = NULL, changed_at = ? WHERE id = ?", Date.now(), id);
			} else {
				this.#sql.exec(
					"UPDATE documents SET state = 'deleting', title = '', summary = '{}', trashed_at = NULL, transition_at = NULL, changed_at = ? WHERE id = ? AND state = 'trashed' AND COALESCE(trashed_at, changed_at) = ?",
					Date.now(),
					id,
					expectedTrashedAt,
				);
				if (this.#sql.exec<{ n: number }>("SELECT changes() AS n").one().n !== 1) {
					throw new DocumentError("conflict", "This document changed in Trash; refresh the list and try again");
				}
			}

			await this.#wakeAt(Date.now() + RETRY_MS);
			await this.#purge(uid, id);
			return null;
		});
	}
	async #purge(uid: string, id: string): Promise<void> {
		await (await this.#document(uid, id)).purge(uid, id);
		this.ctx.storage.transactionSync(() => {
			this.#links.remove(id);
			this.#sql.exec("DELETE FROM documents WHERE id = ?", id);
		});
	}

	/** When the next documents are to be asked for their links; undefined when all are known. */
	#nextBackfill(): number | undefined {
		return this.#sql.exec<{ next: number | null }>("SELECT MIN(refs_next_at) AS next FROM documents WHERE state = 'ready' AND refs_indexed = 0").one().next ?? undefined;
	}
	#wakeForBackfill(): void {
		const next = this.#nextBackfill();
		if (next !== undefined) this.ctx.waitUntil(this.#wakeAt(Math.max(Date.now() + BACKFILL_PAUSE_MS, next)));
	}
	/** Each document only notes the request and sends its links by itself, so nothing here waits for a large one. */
	async #backfill(now: number): Promise<void> {
		const due = this.#sql
			.exec<{ id: string; uid: string; refs_tries: number }>(
				"SELECT id, uid, refs_tries FROM documents WHERE state = 'ready' AND refs_indexed = 0 AND refs_next_at <= ? ORDER BY refs_next_at, id LIMIT ?",
				now,
				BACKFILL_BATCH,
			)
			.toArray();
		await Promise.all(
			due.map(async ({ id, uid, refs_tries }) => {
				const retryAt = now + Math.min(BACKFILL_MAX_RETRY_MS, BACKFILL_RETRY_MS * 2 ** refs_tries);
				this.#sql.exec("UPDATE documents SET refs_tries = refs_tries + 1, refs_next_at = ? WHERE id = ?", retryAt, id);
				try {
					const asked = await (await this.#document(uid, id)).tellReferences();
					// It has no links to tell: it is gone, or in Trash, and then they come along when it is restored.
					if (!asked.ok && (asked.error === "not_found" || asked.error === "deleted")) {
						this.#sql.exec("UPDATE documents SET refs_indexed = 1 WHERE id = ?", id);
					}
					unwrap(asked);
				} catch (error) {
					console.error(JSON.stringify({ event: "documents.backfill_failed", id, error: String(error) }));
				}
			}),
		);
	}

	#wakeAt(at: number): Promise<void> {
		return this.#alarm.wakeAt(at);
	}
	override async alarm(): Promise<void> {
		const now = Date.now();
		// While links are read, the alarm comes every few seconds. What failed below is not to be repeated that often.
		const isForBackfill = (this.#nextBackfill() ?? Number.POSITIVE_INFINITY) <= now;
		if (!isForBackfill || now - this.#maintainedAt >= RETRY_MS) {
			this.#maintainedAt = now;
			await this.#maintain(now);
		}
		await this.#backfill(now);
		await this.#planAlarm(now);
	}
	async #maintain(now: number): Promise<void> {
		// Reconcile fenced transitions first (idempotent): a crashed or
		// lost-reply trash/restore converges here without operator help.
		// `restoring` rows are deliberately excluded from expiry purge below.
		const pending = this.#sql
			.exec<{ id: string; uid: string; state: string; trashed_at: number | null; transition_at: number | null }>(
				"SELECT id, uid, state, trashed_at, transition_at FROM documents WHERE state IN ('trashing', 'restoring') ORDER BY changed_at ASC",
			)
			.toArray();
		for (const row of pending) {
			try {
				if (row.state === "trashing") await this.#settleTrashing(row.uid, row.id, row.trashed_at ?? row.transition_at ?? now);
				else await this.#settleRestoring(row.uid, row.id);
			} catch (error) {
				console.error(JSON.stringify({ event: "documents.transition_failed", id: row.id, state: row.state, error: String(error) }));
			}
		}
		this.#sql.exec(
			"UPDATE documents SET state = 'deleting', title = '', summary = '{}', trashed_at = NULL, transition_at = NULL, changed_at = ? WHERE state = 'trashed' AND COALESCE(trashed_at, changed_at) <= ?",
			now,
			now - DOCUMENT_TRASH_RETENTION_MS,
		);
		const due = this.#sql
			.exec<{ id: string; uid: string }>("SELECT id, uid FROM documents WHERE state = 'deleting' OR (state = 'creating' AND changed_at <= ?)", now - ABANDONED_MS)
			.toArray();
		for (const { id, uid } of due) {
			try {
				await this.#purge(uid, id);
			} catch (error) {
				console.error(JSON.stringify({ event: "documents.purge_failed", id, error: String(error) }));
			}
		}
	}
	async #planAlarm(now: number): Promise<void> {
		const candidates: number[] = [];
		const backfill = this.#nextBackfill();
		if (backfill !== undefined) candidates.push(Math.max(now + BACKFILL_PAUSE_MS, backfill));
		const deleting = this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE state = 'deleting'").one().n;
		if (deleting > 0) candidates.push(now + RETRY_MS);
		const creating = this.#sql.exec<{ earliest: number | null }>("SELECT MIN(changed_at) AS earliest FROM documents WHERE state = 'creating'").one().earliest;
		if (creating !== null) candidates.push(Math.max(now + RETRY_MS, creating + ABANDONED_MS));
		const transitioning = this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE state IN ('trashing', 'restoring')").one().n;
		if (transitioning > 0) candidates.push(now + RETRY_MS);
		const trashed = this.#sql
			.exec<{ earliest: number | null }>("SELECT MIN(COALESCE(trashed_at, changed_at)) AS earliest FROM documents WHERE state = 'trashed'")
			.one().earliest;
		if (trashed !== null) candidates.push(Math.max(now + RETRY_MS, trashed + DOCUMENT_TRASH_RETENTION_MS));
		if (candidates.length > 0) await this.#wakeAt(Math.min(...candidates));
	}
}
