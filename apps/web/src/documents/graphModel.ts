/** The graph of the library and the neighborhood of one document, as the layout and the renderer take them. */
import type { GraphEdgeInput, GraphNodeInput } from "@pika/docs-canvas/graph";
import { type DocumentGraph, type DocumentGraphEdge, type DocumentLinks, normalizeTitle, type OutgoingLink } from "@pika/documents";

/**
 * Ids of documents and the titles that no document has are two spaces of names: a title can read like an id. So each has its own
 * beginning. What is behind it is never read again: `targets` says what a node stands for.
 */
export const documentKey = (id: string): string => `doc:${id}`;
const unresolvedKey = (normTitle: string): string => `unresolved:${normTitle}`;

/**
 * Why a link leads to no document. `several`: of the documents that have the title, none was chosen. `deleted`: the link names a document
 * by its id that is gone. `clipped`: only the beginning of the title is known, which can be the title of another document.
 */
export type UnresolvedState = "missing" | "several" | "deleted" | "clipped";
export type GraphTarget = { id: string } | { title: string; state: UnresolvedState };

/** What is said of a `clipped` target in place of a way to follow it. */
export const CLIPPED_REASON = "Title too long, open it from the text";

/** Whether the title can be looked up, or a document created with it. */
export const canFollow = (state: UnresolvedState): boolean => state === "missing" || state === "several";

/**
 * Whether the server can have cut this title of a link. It keeps `MAX_SHOWN_TITLE_CHARS` (160, in workers/pika-docs/src/link-index.ts)
 * UTF-16 units, or one less where the cut would part a surrogate pair, and the answer does not say so. A whole title of exactly that
 * length reads the same and is not followed either. That is accepted: the link in the text still works.
 */
export const canBeClipped = (title: string): boolean => title.length >= 159;

/** For a link that is not resolved. What is cut is not asked for, even when several documents have the title. */
export function stateOfLink({ targetDocId, targetTitle, ambiguous }: OutgoingLink): UnresolvedState {
	if (targetDocId) return "deleted";
	if (canBeClipped(targetTitle)) return "clipped";
	return ambiguous ? "several" : "missing";
}

export interface LibraryGraph {
	nodes: readonly GraphNodeInput[];
	edges: readonly GraphEdgeInput[];
	/** What a node stands for, by its key. */
	targets: ReadonlyMap<string, GraphTarget>;
}

const toNode = ({ id, type, ...rest }: DocumentGraph["nodes"][number]): GraphNodeInput => ({
	id: documentKey(id),
	docType: type,
	title: rest.title.trim() || "Untitled",
	folder: rest.folder,
	tags: rest.tags,
	updatedAt: rest.updatedAt,
});
const toEdge = ({ source, target, resolved }: DocumentGraphEdge): GraphEdgeInput => ({
	source: documentKey(source),
	target: resolved ? documentKey(target) : unresolvedKey(target),
});

export function graphOfLibrary({ nodes, unresolved, edges }: DocumentGraph): LibraryGraph {
	const targets = new Map<string, GraphTarget>(nodes.map(({ id }) => [documentKey(id), { id }]));
	for (const { title, normTitle, ambiguous } of unresolved) {
		// `normTitle` is made from all of the title, and `title` can be cut.
		const isClipped = normalizeTitle(title) !== normTitle;
		targets.set(unresolvedKey(normTitle), { title, state: isClipped ? "clipped" : ambiguous ? "several" : "missing" });
	}
	return {
		nodes: [
			...nodes.map(toNode),
			...unresolved.map(({ title, normTitle }) => ({ id: unresolvedKey(normTitle), title: title.trim() || "Untitled", unresolved: true })),
		],
		edges: edges.map(toEdge),
		targets,
	};
}

/** The document and its neighbors. Titles without a document are known only for its own links. */
export function graphAround({ documentId, outgoing, neighbors }: DocumentLinks): LibraryGraph {
	const nodes = (neighbors?.nodes ?? []).map(toNode);
	const edges = (neighbors?.edges ?? []).map(toEdge);
	const targets = new Map<string, GraphTarget>((neighbors?.nodes ?? []).map(({ id }) => [documentKey(id), { id }]));
	for (const link of outgoing) {
		if (link.resolved) continue;
		const { targetDocId, targetTitle } = link;
		const key = targetDocId ? documentKey(targetDocId) : unresolvedKey(normalizeTitle(targetTitle));
		if (!targets.has(key)) nodes.push({ id: key, title: targetTitle.trim() || "Untitled", unresolved: true });
		targets.set(key, { title: targetTitle, state: stateOfLink(link) });
		edges.push({ source: documentKey(documentId), target: key });
	}
	return { nodes, edges, targets };
}
