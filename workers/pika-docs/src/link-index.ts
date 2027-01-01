/**
 * The links, tags, and past titles of one owner's documents, in the database of the library. Rows stay while a document is in Trash, and
 * every answer is about ready documents only. Which document a title means is decided when somebody asks, so renaming, trashing, and
 * restoring need no change here.
 */
import { MAX_LINK_HEADING_CHARS, MAX_SNIPPET_CHARS } from "@pika/docs-text/links";
import {
	type Backlink,
	DocumentError,
	type DocumentFolder,
	type DocumentGraph,
	type DocumentGraphEdge,
	type DocumentGraphNode,
	type DocumentLinks,
	type DocumentMatch,
	type DocumentNeighbors,
	type LinkedDocument,
	normalizeTitle,
	type OutgoingLink,
	type UnresolvedTarget,
} from "@pika/documents";
import type { References } from "./references.ts";

const PAST_TITLES = 20;
/** Of what a link says, as it is shown. Which title it means is told by all of its characters. */
const MAX_SHOWN_TITLE_CHARS = 160;

/**
 * Bounds of one answer. It crosses a call between objects, which holds 32 MiB, and then a phone has to read it. The bytes are those of
 * the JSON. An ordinary library of 5,000 documents with 8 links each needs 4.1 MiB, most of it for links.
 */
const MIB = 1024 * 1024;
const GRAPH_NODE_BYTES = 2 * MIB;
const GRAPH_LIST_BYTES = 0.5 * MIB;
const GRAPH_LINK_BYTES = 4 * MIB;
const GRAPH_UNRESOLVED = 5_000;
const GRAPH_TAGS = 1_000;
/** Links that are read for one answer, repeated ones included. */
const GRAPH_LINKS = 200_000;
const NEIGHBOR_LINKS = 50_000;
const TAGS_PER_NODE = 50;
const LISTED_LINKS = 1_000;
const LISTED_BYTES = MIB;
const NEIGHBORS = 300;
const NEIGHBOR_BYTES = MIB;

const encoder = new TextEncoder();
/** Takes values into an answer as long as there is room for them, and remembers when there was none. */
class Room {
	/** Full: nothing more goes in. */
	isCut = false;
	/** Something was left out for another reason. */
	isShort = false;
	#bytes: number;

	constructor(bytes: number) {
		this.#bytes = bytes;
	}
	has(value: unknown): boolean {
		const bytes = encoder.encode(JSON.stringify(value)).byteLength + 1;
		this.#bytes -= bytes;
		if (this.#bytes < 0) this.isCut = true;
		return !this.isCut;
	}
	/** From the start, so that what is left out is always the end. */
	fill<T>(values: Iterable<T>, limit = Number.POSITIVE_INFINITY): T[] {
		const taken: T[] = [];
		for (const value of values) {
			if (taken.length >= limit) this.isCut = true;
			if (this.isCut || !this.has(value)) break;
			taken.push(value);
		}
		return taken;
	}
}

type LinkRow = { source_id: string; target_id: string | null; target_title: string | null; target_norm: string | null; heading: string | null; snippet: string };
type EdgeRow = Omit<LinkRow, "snippet">;
type ReadyDocument = LinkedDocument & { updatedAt: number };

/** The ready documents, by id and by title. */
class Ready {
	readonly byId = new Map<string, ReadyDocument>();
	readonly #sql: SqlStorage;
	readonly #byTitle = new Map<string, string[]>();
	#byPastTitle: Map<string, string[]> | undefined;

	constructor(sql: SqlStorage) {
		this.#sql = sql;
		const rows = sql.exec<{ id: string; title: string; type: string; folder: string; updated_at: number }>(
			"SELECT id, title, COALESCE(json_extract(summary, '$.type'), '') AS type, folder, updated_at FROM documents WHERE state = 'ready' ORDER BY updated_at DESC, id",
		);
		for (const { updated_at, ...row } of rows) {
			this.byId.set(row.id, { ...row, updatedAt: updated_at });
			add(this.#byTitle, normalizeTitle(row.title), row.id);
		}
	}
	titled(norm: string): readonly string[] {
		return this.#byTitle.get(norm) ?? [];
	}
	onceTitled(norm: string): readonly string[] {
		if (!this.#byPastTitle) {
			this.#byPastTitle = new Map();
			const rows = this.#sql.exec<{ doc_id: string; norm_title: string }>("SELECT doc_id, norm_title FROM document_past_titles ORDER BY n DESC");
			for (const { doc_id, norm_title } of rows) if (this.byId.has(doc_id)) add(this.#byPastTitle, norm_title, doc_id);
		}
		return this.#byPastTitle.get(norm) ?? [];
	}
	/** What a link by title can mean. The title a document has now counts before one that another had. */
	candidates(norm: string): readonly string[] {
		const now = this.titled(norm);
		return now.length > 0 ? now : this.onceTitled(norm);
	}
	/** The document a link leads to, unless there is none or it could be several. */
	target({ target_id, target_norm }: Pick<LinkRow, "target_id" | "target_norm">): ReadyDocument | undefined {
		if (target_id !== null) return this.byId.get(target_id);
		const ids = this.candidates(target_norm ?? "");
		return ids.length === 1 ? this.byId.get(ids[0]!) : undefined;
	}
	isAmbiguous({ target_id, target_norm }: Pick<LinkRow, "target_id" | "target_norm">): boolean {
		return target_id === null && this.candidates(target_norm ?? "").length > 1;
	}
}
function add(map: Map<string, string[]>, key: string, id: string): void {
	const ids = map.get(key);
	if (ids) ids.push(id);
	else map.set(key, [id]);
}

/** What a link says about a target that cannot be told. */
const writtenTitle = (row: Pick<LinkRow, "target_title">) => row.target_title || "Missing document";
const EDGE_COLUMNS = `l.source_id, l.target_id, substr(l.target_title, 1, ${MAX_SHOWN_TITLE_CHARS}) AS target_title, l.target_norm,
	substr(l.heading, 1, ${MAX_LINK_HEADING_CHARS}) AS heading`;
const COLUMNS = `${EDGE_COLUMNS}, substr(l.snippet, 1, ${MAX_SNIPPET_CHARS}) AS snippet`;
const linked = ({ id, title, type, folder }: ReadyDocument): LinkedDocument => ({ id, title, type, folder });

export class LinkIndex {
	readonly #sql: SqlStorage;

	constructor(sql: SqlStorage) {
		this.#sql = sql;
	}
	createTables(): void {
		// The primary keys are the indexes by document.
		this.#sql.exec(`
			CREATE TABLE IF NOT EXISTS document_links (
				source_id TEXT NOT NULL, n INTEGER NOT NULL, target_id TEXT, target_title TEXT, target_norm TEXT, heading TEXT, snippet TEXT NOT NULL,
				PRIMARY KEY (source_id, n)
			) WITHOUT ROWID;
			CREATE INDEX IF NOT EXISTS document_links_by_target ON document_links (target_id) WHERE target_id IS NOT NULL;
			CREATE INDEX IF NOT EXISTS document_links_by_title ON document_links (target_norm) WHERE target_norm IS NOT NULL;
			CREATE TABLE IF NOT EXISTS document_tags (doc_id TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (doc_id, tag)) WITHOUT ROWID;
			CREATE INDEX IF NOT EXISTS document_tags_by_tag ON document_tags (tag);
			CREATE TABLE IF NOT EXISTS document_past_titles (
				n INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL, title TEXT NOT NULL, norm_title TEXT NOT NULL, updated_at INTEGER NOT NULL,
				UNIQUE (doc_id, norm_title)
			);
		`);
	}

	// The three that write belong into a transaction of the caller, together with the row of the document.

	replace(id: string, { links, tags }: References): void {
		this.#sql.exec("DELETE FROM document_links WHERE source_id = ?", id);
		for (const [n, { targetId, title, heading, snippet }] of links.entries()) {
			this.#sql.exec(
				"INSERT INTO document_links (source_id, n, target_id, target_title, target_norm, heading, snippet) VALUES (?, ?, ?, ?, ?, ?, ?)",
				id,
				n,
				targetId ?? null,
				title?.slice(0, MAX_SHOWN_TITLE_CHARS).replace(/[\ud800-\udbff]$/, "") ?? null,
				targetId === undefined ? normalizeTitle(title ?? "") : null,
				heading ?? null,
				snippet,
			);
		}
		this.#sql.exec("DELETE FROM document_tags WHERE doc_id = ?", id);
		for (const tag of tags) this.#sql.exec("INSERT OR IGNORE INTO document_tags (doc_id, tag) VALUES (?, ?)", id, tag.toLowerCase());
	}
	/** So that links by the old title still lead to the document. */
	renamed(id: string, before: string, now: string): void {
		const [old, present] = [normalizeTitle(before), normalizeTitle(now)];
		if (old === present) return;
		this.#sql.exec("DELETE FROM document_past_titles WHERE doc_id = ? AND norm_title IN (?, ?)", id, old, present);
		// Every new document begins with this one.
		if (old === "" || old === "untitled") return;
		this.#sql.exec("INSERT INTO document_past_titles (doc_id, title, norm_title, updated_at) VALUES (?, ?, ?, ?)", id, before, old, Date.now());
		this.#sql.exec(
			"DELETE FROM document_past_titles WHERE doc_id = ? AND n NOT IN (SELECT n FROM document_past_titles WHERE doc_id = ? ORDER BY n DESC LIMIT ?)",
			id,
			id,
			PAST_TITLES,
		);
	}
	remove(id: string): void {
		this.#sql.exec("DELETE FROM document_links WHERE source_id = ?", id);
		this.#sql.exec("DELETE FROM document_tags WHERE doc_id = ?", id);
		this.#sql.exec("DELETE FROM document_past_titles WHERE doc_id = ?", id);
	}

	resolve(title: string): DocumentMatch[] {
		const ready = new Ready(this.#sql);
		const norm = normalizeTitle(title);
		const now = ready.titled(norm);
		const match = (matchedBy: DocumentMatch["matchedBy"]) => (id: string) => ({ ...linked(ready.byId.get(id)!), matchedBy });
		return [...now.map(match("title")), ...ready.onceTitled(norm).filter((id) => !now.includes(id)).map(match("past_title"))];
	}

	links(id: string, depth?: 1 | 2): DocumentLinks {
		const ready = new Ready(this.#sql);
		if (!ready.byId.has(id)) throw new DocumentError("not_found", "The document does not exist");
		const out = new Room(LISTED_BYTES);
		const back = new Room(LISTED_BYTES);
		const around = depth && this.#neighbors(ready, id, depth);
		const outgoing = this.#outgoing(id, LISTED_LINKS + 1).map((row): OutgoingLink => {
			const target = ready.target(row);
			return {
				resolved: target !== undefined,
				...(target
					? { targetDocId: target.id, targetTitle: target.title, targetType: target.type, targetFolder: target.folder }
					: { ...(row.target_id !== null && { targetDocId: row.target_id }), targetTitle: writtenTitle(row) }),
				...(ready.isAmbiguous(row) && { ambiguous: true as const }),
				...(row.heading !== null && { heading: row.heading }),
				snippet: row.snippet,
			};
		});
		const backlinks = this.#incoming(ready, id, LISTED_LINKS + 1).map((row): Backlink => {
			const { id: sourceDocId, ...source } = linked(ready.byId.get(row.source_id)!);
			return { sourceDocId, ...source, ...(row.heading !== null && { heading: row.heading }), snippet: row.snippet };
		});
		const answer = { documentId: id, outgoing: out.fill(outgoing, LISTED_LINKS), backlinks: back.fill(backlinks, LISTED_LINKS), tags: this.#tags(id) };
		return { ...answer, ...(around && { neighbors: around.neighbors }), ...((out.isCut || back.isCut || around?.isCut) && { truncated: true as const }) };
	}
	#outgoing(id: string, limit: number): LinkRow[] {
		return this.#sql.exec<LinkRow>(`SELECT ${COLUMNS} FROM document_links l WHERE l.source_id = ? ORDER BY l.n LIMIT ?`, id, limit).toArray();
	}
	/** Links of other ready documents that lead here, by id and by every title that means this document alone. The document changed last comes first. */
	#incoming(ready: Ready, id: string, limit: number): LinkRow[] {
		const select = (column: "target_id" | "target_norm", value: string) =>
			this.#sql
				.exec<LinkRow>(
					`SELECT ${COLUMNS} FROM document_links l JOIN documents d ON d.id = l.source_id AND d.state = 'ready'
					 WHERE l.${column} = ? AND l.source_id <> ? ORDER BY d.updated_at DESC, l.source_id, l.n LIMIT ?`,
					value,
					id,
					limit,
				)
				.toArray();
		const past = this.#sql.exec<{ norm_title: string }>("SELECT norm_title FROM document_past_titles WHERE doc_id = ? ORDER BY n DESC", id).toArray();
		const titles = new Set([normalizeTitle(ready.byId.get(id)!.title), ...past.map((row) => row.norm_title)]);
		const own = [...titles].filter((norm) => ready.target({ target_id: null, target_norm: norm })?.id === id);
		const rows = [select("target_id", id), ...own.map((norm) => select("target_norm", norm))].flat();
		const order = (row: LinkRow) => ready.byId.get(row.source_id)!.updatedAt;
		rows.sort((a, b) => order(b) - order(a) || (a.source_id < b.source_id ? -1 : a.source_id > b.source_id ? 1 : 0));
		return rows.slice(0, limit);
	}
	#tags(id: string, limit = -1): string[] {
		return this.#sql.exec<{ tag: string }>("SELECT tag FROM document_tags WHERE doc_id = ? ORDER BY tag LIMIT ?", id, limit).toArray().map((row) => row.tag);
	}
	/** `tags`: one more than a node shows, if there are so many. */
	#node(document: ReadyDocument, tags: readonly string[], room: Room): DocumentGraphNode {
		if (tags.length > TAGS_PER_NODE) room.isShort = true;
		return { ...document, tags: tags.slice(0, TAGS_PER_NODE) };
	}
	#neighbors(ready: Ready, id: string, depth: number): { neighbors: DocumentNeighbors; isCut: boolean } {
		const nodeRoom = new Room(NEIGHBOR_BYTES);
		const edgeRoom = new Room(NEIGHBOR_BYTES);
		const nodes = new Map<string, DocumentNeighbors["nodes"][number]>();
		const edges = new Map<string, DocumentGraphEdge>();
		const reach = (document: ReadyDocument, distance: number): boolean => {
			if (nodes.has(document.id)) return true;
			if (nodes.size > NEIGHBORS) nodeRoom.isCut = true;
			if (nodeRoom.isCut) return false;
			const node = { ...this.#node(document, this.#tags(document.id, TAGS_PER_NODE + 1), nodeRoom), distance };
			if (!nodeRoom.has(node)) return false;
			nodes.set(document.id, node);
			return true;
		};
		reach(ready.byId.get(id)!, 0);
		let left = NEIGHBOR_LINKS;
		for (let distance = 1; distance <= depth; distance++) {
			for (const [from] of [...nodes].filter(([, node]) => node.distance === distance - 1)) {
				if (left === 0) {
					edgeRoom.isShort = true;
					break;
				}
				const incoming = this.#incoming(ready, from, LISTED_LINKS + 1);
				const rows = [...this.#outgoing(from, left + 1), ...incoming];
				if (rows.length > left || incoming.length > LISTED_LINKS) edgeRoom.isShort = true;
				const found = new Map<string, DocumentGraphEdge>();
				for (const row of rows.slice(0, left)) {
					const target = ready.target(row);
					if (target && target.id !== row.source_id) connect(found, row, target.id, true);
				}
				left = Math.max(0, left - rows.length);
				for (const [key, edge] of found) {
					if (edges.has(key) || !reach(ready.byId.get(edge.source === from ? edge.target : edge.source)!, distance)) continue;
					if (!edgeRoom.isCut && edgeRoom.has(edge)) edges.set(key, edge);
				}
			}
		}
		const isCut = [nodeRoom, edgeRoom].some((room) => room.isCut || room.isShort);
		return { neighbors: { nodes: [...nodes.values()], edges: [...edges.values()] }, isCut };
	}

	/**
	 * The documents changed last come first, with their links, so those of the oldest are left out when there is no room for all. The
	 * number of queries does not depend on the number of documents: tags and links are read along with them, in the order of `Ready`.
	 */
	graph(folders: DocumentFolder[], backfillPending: boolean): DocumentGraph {
		const ready = new Ready(this.#sql);
		const nodeRoom = new Room(GRAPH_NODE_BYTES);
		const listRoom = new Room(GRAPH_LIST_BYTES);
		const linkRoom = new Room(GRAPH_LINK_BYTES);
		const nodes = new Map<string, DocumentGraphNode>();
		const tagged = this.#sql.exec<{ id: string; tags: string }>(
			`SELECT d.id, (SELECT json_group_array(tag) FROM (SELECT tag FROM document_tags WHERE doc_id = d.id ORDER BY tag LIMIT ?)) AS tags
			 FROM documents d WHERE d.state = 'ready' ORDER BY d.updated_at DESC, d.id`,
			TAGS_PER_NODE + 1,
		);
		for (const row of tagged) {
			const node = this.#node(ready.byId.get(row.id)!, JSON.parse(row.tags) as string[], nodeRoom);
			if (!nodeRoom.has(node)) break;
			nodes.set(row.id, node);
		}
		const tags = this.#sql
			.exec<{ tag: string; count: number }>(
				`SELECT t.tag, COUNT(*) AS count FROM document_tags t JOIN documents d ON d.id = t.doc_id AND d.state = 'ready'
				 GROUP BY t.tag ORDER BY count DESC, t.tag LIMIT ?`,
				GRAPH_TAGS + 1,
			)
			.toArray();

		const edges: DocumentGraphEdge[] = [];
		const unresolved = new Map<string, UnresolvedTarget>();
		// The order of the join makes SQLite walk the documents by time and stop as soon as nobody reads on.
		const links = this.#sql.exec<EdgeRow>(
			`SELECT ${EDGE_COLUMNS} FROM documents d CROSS JOIN document_links l ON l.source_id = d.id
			 WHERE d.state = 'ready' ORDER BY d.updated_at DESC, d.id, l.n LIMIT ?`,
			GRAPH_LINKS + 1,
		);
		for (const [source, rows] of bySource(links, GRAPH_LINKS, linkRoom)) {
			// The nodes are the first documents in the same order.
			if (!nodes.has(source)) break;
			const found = new Map<string, DocumentGraphEdge>();
			const named = new Map<string, UnresolvedTarget>();
			for (const row of rows) {
				const target = ready.target(row);
				if (target) {
					if (target.id !== source) connect(found, row, target.id, true);
					continue;
				}
				const title = writtenTitle(row);
				const normTitle = row.target_norm ?? normalizeTitle(title);
				connect(found, row, normTitle, false);
				const known = named.get(normTitle);
				if (!known) named.set(normTitle, { title, normTitle, count: 1, ...(ready.isAmbiguous(row) && { ambiguous: true as const }) });
				else if (ready.isAmbiguous(row)) known.ambiguous = true;
			}
			for (const edge of found.values()) {
				if (edge.resolved && !nodes.has(edge.target)) continue;
				if (!edge.resolved && !unresolved.has(edge.target) && unresolved.size >= GRAPH_UNRESOLVED) {
					linkRoom.isShort = true;
					continue;
				}
				const isNew = !edge.resolved && !unresolved.has(edge.target);
				// Room for the target as large as it can become when further documents link there.
				if (!linkRoom.has(isNew ? [edge, { ...named.get(edge.target), count: nodes.size, ambiguous: true }] : edge)) break;
				edges.push(edge);
				if (edge.resolved) continue;
				const known = unresolved.get(edge.target);
				if (!known) unresolved.set(edge.target, named.get(edge.target)!);
				else {
					known.count++;
					if (named.get(edge.target)!.ambiguous) known.ambiguous = true;
				}
			}
		}
		const answer = {
			nodes: [...nodes.values()],
			unresolved: [...unresolved.values()],
			edges,
			folders: listRoom.fill(folders),
			tags: listRoom.fill(tags, GRAPH_TAGS),
			backfillPending,
		};
		const isCut = [nodeRoom, listRoom, linkRoom].some((room) => room.isCut || room.isShort);
		return { ...answer, ...(isCut && { truncated: true as const }) };
	}
}

/** The links of one document after the other. Ends when the room is full, and fills it at the limit, without the document that was not read to its end. */
function* bySource(rows: Iterable<EdgeRow>, limit: number, room: Room): Generator<[string, EdgeRow[]]> {
	let group: EdgeRow[] = [];
	let read = 0;
	for (const row of rows) {
		if (group.length > 0 && group[0]!.source_id !== row.source_id) {
			yield [group[0]!.source_id, group];
			if (room.isCut) return;
			group = [];
		}
		// Only now: when this row belongs to the next document, the one before was read to its end.
		if (read++ === limit) {
			room.isCut = true;
			return;
		}
		group.push(row);
	}
	if (group.length > 0) yield [group[0]!.source_id, group];
}

/** One edge for each pair. */
function connect(edges: Map<string, DocumentGraphEdge>, { source_id, heading }: EdgeRow, target: string, resolved: boolean): void {
	const key = `${source_id} ${resolved} ${target}`;
	const known = edges.get(key);
	if (!known) edges.set(key, { source: source_id, target, resolved, ...(heading !== null && { heading }) });
	else if (heading !== null) known.heading ??= heading;
}
