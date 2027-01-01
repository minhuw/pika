/** Shared data types of Pika cloud documents. No runtime dependency on a browser, Node, or a Worker. */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** The types this build knows. Readers must tolerate others: an unknown type is listed, but cannot be opened. */
export const DOCUMENT_TYPES = ["text", "typst", "slides", "web", "diagram", "table", "latex"] as const;
export type KnownDocumentType = (typeof DOCUMENT_TYPES)[number];
export type DocumentType = KnownDocumentType | (string & {});

/**
 * One agent session, and the address comments are sent to.
 * With `conversationId` it is a Cloud Conversation; otherwise a coding agent reached by relay through `sessionId`.
 */
export interface AgentRef {
	sessionId: string;
	name: string;
	nodeId?: string;
	agentId?: string;
	conversationId?: string;
	/** Cloud Bot recipient; `DocumentDO` is the sole cloud sender for this target. */
	botId?: string;
}

/** Cloud targets are delivered by `DocumentDO` over the private `PIKA_EDGE` binding; clients deliver only Node targets. */
export function isCloudBatchTarget(to: Pick<AgentRef, "conversationId" | "botId">): boolean {
	return Boolean(to.conversationId || to.botId);
}
export type Author = { kind: "owner" } | { kind: "agent"; agent: AgentRef };

/** Shared by cloud documents and files in a checkout. Storage and merge details belong to the host. */
export interface Proposal {
	id: string;
	document: { kind: "cloud"; id: string } | { kind: "file"; nodeId: string; root: string };
	author: Author;
	turnId: string;
	createdAt: number;
	updatedAt: number;
	state: "open" | "settled" | "withdrawn";
	edits: ProposalEdit[];
}

export interface ProposalRef {
	/** Absent decides every place of the revision. */
	places?: string[];
	id: string;
	revision: number;
}
export interface ProposalPlace {
	/** A canvas place can change both words and presentation. */
	formatting?: boolean;
	current?: EditText;
	missing?: boolean;
	label: string;
	anchor?: DocAnchor;
	kind: EditPair["kind"];
	before?: EditText;
	after?: EditText;
}
/** One independently decidable place inside a single change. */
export interface ProposalPart extends ProposalPlace {
	/** Presentation derived when opening a saved proposal. */
	columnName?: string;
	targets?: string[];
	/** Field-level pairs derived from a canvas patch, never matched by list order. */
	comparisons?: Pick<ProposalPlace, "label" | "before" | "after" | "current" | "missing">[];
	notes?: { before: string; after: string };
	detail?: string;
	key: string;
	/** Changed canvas elements. The containing slide/page is in anchor.data. */
	elements?: { id: string; kind: EditPair["kind"] }[];
	why?: string;
}

export interface ProposalEdit extends ProposalRef, ProposalPlace {
	parts?: ProposalPart[];
	state: "open" | "outdated";
	why?: string;
}
export interface ProposalDecision {
	places?: { id: string; revision: number; count: number }[];
	decided: string[];
	left: { id: string; why: string }[];
}
export type AgentWrites = "direct" | "review";

export function supportsReview(type: DocumentType): boolean {
	return (
		type === "table" || type === "slides" || type === "diagram" || type === "text" || type === "typst" || type === "web" || type === "latex"
	);
}

export interface DocumentSummary {
	/** Present only on servers and types supporting Review. */
	agentWrites?: AgentWrites;
	id: string;
	type: DocumentType;
	title: string;
	/** Milliseconds since the epoch, as every time in this package. */
	createdAt: number;
	updatedAt: number;
	lastEditor?: Author;
	/** The last agent that edited or replied: the default receiver of a batch of comments. */
	lastAgent?: AgentRef;
	openThreads: number;
	/** Edits of agents that wait for the owner's decision. Older servers, and summaries stored before this field, do not have it. */
	openProposals?: number;
	/**
	 * Where it is filed, such as "Research/Graphs". Absent at the root, from older servers, and wherever the document itself answers
	 * instead of the library, as in `get`, `rename`, and a session.
	 */
	folder?: string;
}

/** A folder exists as long as a document is in it. */
export interface DocumentFolder {
	path: string;
	/** Documents right in it, without those of the folders below. */
	count: number;
}
export interface DocumentTag {
	/** Lower case, without `#`. */
	tag: string;
	count: number;
}
/** A document as links and the graph show it. Here `folder` is always there, and empty at the root. */
export interface LinkedDocument {
	id: string;
	title: string;
	type: DocumentType;
	folder: string;
}
export interface DocumentMatch extends LinkedDocument {
	/** `past_title`: it was renamed since. */
	matchedBy: "title" | "past_title";
}

export interface DocumentGraphNode extends LinkedDocument {
	tags: string[];
	updatedAt: number;
}
/** What links name, but no document can be told for. */
export interface UnresolvedTarget {
	title: string;
	/** Names it in `DocumentGraphEdge.target`. */
	normTitle: string;
	/** Documents that link there. */
	count: number;
	/** Several documents have this title, so none was chosen. */
	ambiguous?: true;
}
/** One for each pair, however many links there are between the two, and none from a document to itself. */
export interface DocumentGraphEdge {
	source: string;
	/** The id of a node when `resolved`, and otherwise the `normTitle` of an unresolved target. */
	target: string;
	resolved: boolean;
	/** Of the first link that names one. */
	heading?: string;
}
export interface DocumentGraph {
	nodes: DocumentGraphNode[];
	unresolved: UnresolvedTarget[];
	edges: DocumentGraphEdge[];
	folders: DocumentFolder[];
	tags: DocumentTag[];
	/** Links of some older documents are not read yet. They follow by themselves. */
	backfillPending: boolean;
	/**
	 * The library is larger than one answer. Documents changed last are in it with their links; the oldest, rare tags, or links are left
	 * out, and counts are of what was read. Every edge still has both of its ends.
	 */
	truncated?: true;
}

export interface OutgoingLink {
	resolved: boolean;
	/** Also without `resolved`, when the link names a document by its id that is not there any more. */
	targetDocId?: string;
	/** The present title when `resolved`, and otherwise what the link says. */
	targetTitle: string;
	/** Only when `resolved`. */
	targetType?: DocumentType;
	targetFolder?: string;
	/** As in `UnresolvedTarget`. */
	ambiguous?: true;
	heading?: string;
	/** The line around the link. */
	snippet: string;
}
export interface Backlink {
	sourceDocId: string;
	title: string;
	type: DocumentType;
	folder: string;
	heading?: string;
	snippet: string;
}
/** Documents that are at most `depth` links away, in either direction. */
export interface DocumentNeighbors {
	/** The document itself is the first, at distance 0. */
	nodes: (DocumentGraphNode & { distance: number })[];
	/** Only resolved ones, and only those that lead to the nodes. */
	edges: DocumentGraphEdge[];
}
export interface DocumentLinks {
	documentId: string;
	outgoing: OutgoingLink[];
	/** Those of the document changed last come first. */
	backlinks: Backlink[];
	tags: string[];
	/** Only when a depth was asked for. */
	neighbors?: DocumentNeighbors;
	/** There are more links, backlinks, or neighbors than one answer holds. */
	truncated?: true;
}

/**
 * A place in a document. `data` belongs to the document type; everybody else treats it as opaque.
 * `quote` is the content at the time the anchor was made: it is shown when the place is gone, and it helps to find the place again.
 * Whether an anchor is attached is never stored. It is the answer of `DocumentTypeModule.resolveAnchor` for the present content.
 */
export interface DocAnchor {
	kind: string;
	data: JsonValue;
	quote: string;
	/** Short name of the place for people and agents, such as "Slide 3 · Title". */
	label: string;
}
export type AnchorResolution =
	| {
			state: "attached";
			/** Sort key in document order. */
			order: number;
			/** Address an agent can use in `read` and `apply`. */
			address: string;
			label: string;
			/** The content there now. */
			excerpt: string;
	  }
	| { state: "detached" };

export interface ThreadMessage {
	id: string;
	author: Author;
	text: string;
	createdAt: number;
	editedAt?: number;
	/** Set on an owner's message once it was stored in a batch. Absent on an owner's message means "not sent yet". */
	batchId?: string;
}
export interface Thread {
	id: string;
	/** The current anchor, moved along by the document type when it moves content. */
	anchor: DocAnchor;
	status: "open" | "resolved";
	createdAt: number;
	resolvedAt?: number;
	/** Time of the last batch this thread was part of. */
	sentAt?: number;
	messages: ThreadMessage[];
}

/** Comments sent to one agent together. It is stored with the document before anything is announced to the agent. */
export interface CommentBatch {
	id: string;
	to: AgentRef;
	note?: string;
	threadIds: string[];
	createdAt: number;
	/** `stored`: nobody was told yet, or the confirmation was lost; sending the same batch again is safe. */
	delivery: "stored" | "announced";
	announcedAt?: number;
	/** First time the receiving agent read the batch. */
	readAt?: number;
	/** Canonical announcement text frozen at commit time so retries never regenerate a mutable message. */
	frozenAnnouncement?: string;
	/** Frozen cloud admission request body committed atomically with the batch (DocumentDO retries send it verbatim). Gone once announced, and never told to clients. */
	frozenPayload?: string;
}

/** A piece of content as the owner reads it: plain text, never markup of the type. */
export interface EditText {
	/** Available on demand when the complete value is in the local patch. */
	fullText?: string;
	text: string;
	/** The server cut it: the history has the whole. */
	cut?: true;
}

/** One place that an edit touched, with what was there and what is there now. Suggestions that wait for the owner use the same pair. */
export interface EditPair {
	/** Further values may come later; a reader treats an unknown one like `replaced`. */
	kind: "replaced" | "inserted" | "deleted";
	/** Short name of the place, as in `DocAnchor.label`. A deleted place has no anchor, so this is all that names it. */
	label: string;
	/** Index into the `anchors` of the same change; absent where nothing is left to point at. */
	anchor?: number;
	/** Absent when inserted. */
	before?: EditText;
	/** Absent when deleted. */
	after?: EditText;
}

/** One place inside a multi-place Direct change (such as a Slides or Diagram script) that can be kept or reverted alone. */
export interface DirectPlace {
	key: string;
	label: string;
	kind: "replaced" | "inserted" | "deleted";
	anchor?: DocAnchor;
	detail?: string;
	before?: EditText;
	after?: EditText;
	status: "pending" | "kept" | "reverted";
}

/** Owner words or map values that arrived after their place (slide, shape, chart, page, or file) was deleted elsewhere. */
export interface FallenText {
	readonly id: string;
	readonly text: string;
	/** What was deleted ("Slide 2", "notes.typ"), when known. */
	readonly place?: string;
	/** Who deleted its place (an agent, or the owner in another window). Absent when the log no longer has the deletion. */
	readonly deletedBy?: Author;
	/** When the words fell (ms). */
	readonly at: number;
	/** The agent change that deleted its place, when an agent did. */
	readonly changeId?: string;
}

/** One agent tool call that edited the document. */
export interface AgentChange {
	id: string;
	/** When one agent edit touched several independent places, each place is its own revertible change sharing this id. */
	groupId?: string;
	/** When one canvas/diagram script touched several places, each place can be kept or reverted alone by key. */
	places?: DirectPlace[];
	author: { kind: "agent"; agent: AgentRef };
	/** Changes of one agent turn share it. */
	turnId: string;
	createdAt: number;
	summary: string;
	anchors: DocAnchor[];
	/**
	 * Old and new text of the places it touched. Only while the change is pending, and absent for types that report none, for
	 * changes from before this field, and for the oldest when the pending ones hold too much: then `summary` tells the change.
	 */
	edits?: EditPair[];
	status: "pending" | "kept" | "reverted";
	/**
	 * Only while it is pending: it wrote nothing but cells of a table, and the owner wrote another value into each of them later. It goes
	 * when one of those values does. Older servers never send it.
	 */
	replaced?: true;
	accepted?: true;
	/** Owner words that arrived after this change deleted their place. */
	fallen?: FallenText[];
	/** False once the history needed to undo it was compacted away. Restoring a version still works. */
	revertible: boolean;
}

/** What the revert of a change in a table left as it is, because somebody wrote there since. Each thing counts once, and all are counted. */
export interface RevertKept {
	/** Rows that the change had added and that stay, with their cells and pages. */
	rows: number;
	/** Single cells of other rows. */
	cells: number;
	/** How many of `cells` stay because the option they had was deleted since. Absent when there are none, and from older servers. */
	cellsWithoutOption?: number;
	/** Pages of rows that were there before the change. */
	pages: number;
	/** The rest: rows moved since, and columns, options, and views. */
	other: number;
}

export interface DocumentVersion {
	id: string;
	createdAt: number;
	authors: Author[];
	name?: string;
	kind: "auto" | "named" | "restore";
	bytes: number;
	/** What changed before this version, when the preceding edit or agent turn said so. One line, at most 140 characters. */
	summary?: string;
}

export interface AssetRef {
	/** SHA-256 of the bytes in lowercase hex, so the same bytes have the same id in every document. */
	id: string;
	mimeType: string;
	size: number;
}

/**
 * What came out when a machine of the owner last compiled a document whose type needs that, such as LaTeX. It is kept
 * beside the content: it is no edit, makes no version, and only the newest one is stored.
 */
export interface DocumentOutputReport {
	/** `DocumentTypeModule.outputRevision` of the content that was compiled. */
	revision: string;
	ok: boolean;
	at: number;
	/** "Tectonic 0.17.0" */
	engine: string;
	problems: { severity: "error" | "warning"; message: string; hints: string[]; /** An address for `read`: "main.tex:12". */ address?: string }[];
}

export interface PresenceEntry {
	clientId: string;
	author: Author;
	label: string;
	anchor?: DocAnchor;
}

export const DOCUMENT_LIMITS = {
	titleChars: 200,
	folderChars: 200,
	folderLevels: 8,
	/** Of one document in the index of the library. What comes after them in the text is left out. */
	linksPerDocument: 2_000,
	tagsPerDocument: 200,
	/** Encoded Yjs state of one document, deleted content excluded. */
	documentBytes: 8 * 1024 * 1024,
	/** One Yjs update from a client, and one agent tool call. */
	updateBytes: 4 * 1024 * 1024,
	commentBytes: 16 * 1024,
	threads: 2_000,
	messagesPerThread: 200,
	/** Stored size of one thread, and of all threads of a document. */
	threadBytes: 512 * 1024,
	allThreadsBytes: 8 * 1024 * 1024,
	anchorBytes: 8 * 1024,
	threadsPerBatch: 200,
	opsPerEdit: 100,
	/** Agent changes waiting for a look. When there are more, the oldest count as kept. */
	pendingChanges: 200,
	openProposals: 200,
	proposalBytes: 8 * 1024 * 1024,
	/** One `before` or `after` of an edit pair, and all of them in one change. */
	editTextChars: 2_000,
	editChars: 16_000,
	/** `edits` of all pending changes together, as JSON: every connection starts with them. */
	pendingEditChars: 500_000,
	/** Label of an edit pair. */
	editLabelChars: 200,
	/** Kept and reverted changes that stay in the list. */
	settledChanges: 500,
	assetBytes: 20 * 1024 * 1024,
	/** The stored output of the last good compilation, and the report of the last one. */
	outputBytes: 24 * 1024 * 1024,
	outputReportBytes: 64 * 1024,
	assetBytesPerDocument: 200 * 1024 * 1024,
	/** Largest answer to one agent read. */
	agentReadBytes: 128 * 1024,
	/** Named versions kept; naming a version is bounded, automatic ones are thinned by age. */
	namedVersions: 200,
	/** Automatic versions younger than this are all kept; older ones keep the newest of each hour, then each day. */
	versionRecentMs: 48 * 60 * 60 * 1000,
	versionHourlyMs: 30 * 24 * 60 * 60 * 1000,
	/** Total stored bytes of automatic version snapshots before the oldest unprotected ones go. */
	snapshotBytes: 256 * 1024 * 1024,
	/** Stored updates kept so that changes can be reverted one by one. */
	revertLogBytes: 24 * 1024 * 1024,
	socketsPerDocument: 32,
	/** Image or other file an agent adds, sent as base64 inside JSON. */
	agentAssetBytes: 8 * 1024 * 1024,
	documentsPerOwner: 5_000,
} as const;

export const ASSET_MIME_TYPES = [
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"image/avif",
	"image/svg+xml",
	"font/woff2",
	"font/woff",
	"font/ttf",
	"font/otf",
	"application/pdf",
	"audio/mpeg",
	"video/mp4",
	"video/webm",
] as const;
/** For any other file. Only tables take it, and it is only ever served as a download. */
export const ANY_FILE_TYPE = "application/octet-stream";
export function acceptsAsset(document: DocumentType, mimeType: string): boolean {
	return ASSET_MIME_TYPES.some((type) => type === mimeType) || (document === "table" && mimeType === ANY_FILE_TYPE);
}
/** Files are stored by their hash. The same bytes under a type of the list are known better from then on, and never the other way round. */
export function isBetterKnown(known: string, mimeType: string): boolean {
	return known === ANY_FILE_TYPE && mimeType !== ANY_FILE_TYPE;
}

export const DOCUMENT_ERROR_CODES = [
	/** The content is not what the caller expected. Nothing was applied. `details.conflicts` has the current content. */
	"conflict",
	/** The addressed place does not exist (any more). */
	"address_not_found",
	/** `expected` or a text to find occurs more than once. */
	"ambiguous",
	/** A replacing or deleting operation came without the content the agent believes is there. */
	"expected_required",
	"invalid_operation",
	"invalid_request",
	"unsupported_type",
	"too_large",
	"not_found",
	"deleted",
	"forbidden",
	"unauthorized",
	"history_expired",
	"unavailable",
] as const;
export type DocumentErrorCode = (typeof DOCUMENT_ERROR_CODES)[number];

export interface Conflict {
	address: string;
	field?: string;
	expected?: string;
	current: JsonValue;
}

export class DocumentError extends Error {
	readonly code: DocumentErrorCode;
	readonly details: JsonObject;
	constructor(code: DocumentErrorCode, message: string, details: JsonObject = {}) {
		super(message);
		this.name = "DocumentError";
		this.code = code;
		this.details = details;
	}
	static conflict(message: string, conflicts: Conflict[]): DocumentError {
		return new DocumentError("conflict", message, { conflicts: conflicts as unknown as JsonValue });
	}
}

/** A value that can be watched. `get()` returns the same object until the value changes. */
export interface Store<T> {
	get(): T;
	subscribe(listener: () => void): () => void;
}

/** A document that this device has something of. */
export interface LocalDocument {
	id: string;
	/** Absent for edits that an older build stored without a copy of the document, and for `keepDeleted` when this device has no copy. */
	summary?: DocumentSummary;
	/** Edits and comments the server has not confirmed, those it refused included. */
	waiting: number;
	/** The same as the owner counts it: the page of a row once. Absent when nothing waits, and where text was typed into the document itself, which is stored for each key. */
	edits?: number;
	/** Deleted on another device. The waiting edits are kept, but nobody can send them. Without any, it is kept for `keepDeleted`. */
	deleted?: true;
}

/** What the owner wrote into a part of the document, such as a slide or a file, that somebody else had deleted. It is only on this device. */
export interface LostText {
	readonly id: string;
	readonly text: string;
}

/** What the owner did in the comments that the server refused, or that waited when the document was deleted. It is only on this device. */
export interface RefusedComment {
	readonly id: string;
	/** `other`: without words, as resolving a comment. Only listed for a deleted document. */
	readonly kind: "new" | "reply" | "edit" | "other";
	readonly text: string;
	/** Of a message that was written or changed. */
	readonly messageId?: string;
	/** The words it is about, or the name of the place where it has none, as far as this device knows them. */
	readonly quote?: string;
	readonly code: DocumentErrorCode;
	readonly message: string;
}
