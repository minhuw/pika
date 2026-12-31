export interface GraphNodeInput {
	id: string;
	title: string;
	docType?: string;
	/** Where the document lies, such as `Research/Graphs`. */
	folder?: string | null;
	tags?: readonly string[];
	/** Something is linked under this title, but no document has it yet. */
	unresolved?: boolean;
	updatedAt?: number;
}

/** A link in the document `source` that leads to `target`. */
export interface GraphEdgeInput {
	source: string;
	target: string;
}

export interface GraphFilter {
	/** Words of the title, in any case. */
	query?: string;
	/** This folder and all below it. */
	folder?: string | null;
	/** One tag, with or without `#`, in any case. */
	tag?: string | null;
	/** Nodes without a link to another node that is shown. Shown unless false. */
	showOrphans?: boolean;
	/** Shown unless false. */
	showUnresolved?: boolean;
}

/** Part of a graph. Its edges join two of its nodes, each direction at most once and never a node with itself. */
export interface GraphView {
	nodes: GraphNodeInput[];
	edges: GraphEdgeInput[];
	/** The number of different neighbours of every node, whichever way the links go. */
	degrees: Map<string, number>;
}

type Neighbours = Map<string, Set<string>>;

/** Leaves out edges to nodes that are not there, links of a node to itself, and repeated links. */
export function cleanEdges(nodes: readonly { id: string }[], edges: readonly GraphEdgeInput[]): GraphEdgeInput[] {
	const targets: Neighbours = new Map(nodes.map(({ id }) => [id, new Set()]));
	return edges.filter(({ source, target }) => {
		const seen = targets.get(source);
		if (!seen || source === target || !targets.has(target) || seen.has(target)) return false;
		seen.add(target);
		return true;
	});
}

function neighboursOf(nodes: readonly { id: string }[], edges: readonly GraphEdgeInput[]): Neighbours {
	const all: Neighbours = new Map(nodes.map(({ id }) => [id, new Set()]));
	for (const { source, target } of edges) {
		all.get(source)!.add(target);
		all.get(target)!.add(source);
	}
	return all;
}

function view(nodes: GraphNodeInput[], edges: readonly GraphEdgeInput[]): GraphView {
	const clean = cleanEdges(nodes, edges);
	const degrees = new Map(Array.from(neighboursOf(nodes, clean), ([id, near]) => [id, near.size]));
	return { nodes, edges: clean, degrees };
}

/** The node and all that lie within `depth` links of it in either direction, with every link among them. Empty when the node is not there. */
export function extractLocalSubgraph(
	nodes: readonly GraphNodeInput[],
	edges: readonly GraphEdgeInput[],
	centerId: string,
	depth: 1 | 2,
): GraphView {
	const neighbours = neighboursOf(nodes, cleanEdges(nodes, edges));
	const reached = new Set(neighbours.has(centerId) ? [centerId] : []);
	let frontier = [...reached];
	for (let hop = 0; hop < depth; hop++) {
		const next: string[] = [];
		for (const id of frontier) {
			for (const near of neighbours.get(id)!) {
				if (reached.has(near)) continue;
				reached.add(near);
				next.push(near);
			}
		}
		frontier = next;
	}
	return view(
		nodes.filter(({ id }) => reached.has(id)),
		edges,
	);
}

const folderPath = (folder: string | null | undefined): string => (folder ?? "").replace(/^\/+|\/+$/g, "");
const tagName = (tag: string | null | undefined): string => (tag ?? "").trim().replace(/^#/, "").toLowerCase();

/** The nodes that meet every condition. An unresolved node has no folder and no tags, so it goes when one of them is asked for. */
export function filterGraph(nodes: readonly GraphNodeInput[], edges: readonly GraphEdgeInput[], filter: GraphFilter): GraphView {
	const query = (filter.query ?? "").trim().toLowerCase();
	const folder = folderPath(filter.folder);
	const tag = tagName(filter.tag);
	const met = nodes.filter((node) => {
		if (filter.showUnresolved === false && node.unresolved) return false;
		if (query && !node.title.toLowerCase().includes(query)) return false;
		if (folder && !`${folderPath(node.folder)}/`.startsWith(`${folder}/`)) return false;
		return !tag || (node.tags ?? []).some((own) => tagName(own) === tag);
	});
	const found = view(met, edges);
	if (filter.showOrphans !== false) return found;
	// A node without neighbours takes no edge with it, so the edges stay as they are.
	for (const [id, degree] of found.degrees) if (degree === 0) found.degrees.delete(id);
	return { ...found, nodes: met.filter(({ id }) => found.degrees.has(id)) };
}
