/** Folders, tags, and links of the library, as the list, the graph, and the open document share them. */
import {
	DocumentError,
	type DocumentFolder,
	type DocumentGraph,
	type DocumentLinks,
	type DocumentMatch,
	type DocumentSummary,
	type DocumentsClient,
} from "@pika/documents";
import { type QueryClient, type UseQueryResult, useQuery } from "@tanstack/react-query";

/** Every list of documents. What changes a document invalidates all below it. */
export const LIST_KEY = ["documents"] as const;
/** Apart from the lists, which are asked again every half minute: a graph can have several MiB. */
const GRAPH_KEY = ["document-graph"] as const;
const LINKS_KEY = ["document-links"] as const;
const BACKFILL_MS = 15_000;

/** What the list and the graph show. An empty `folder` is the documents in none. */
export interface DocumentFilter {
	folder?: string;
	tag?: string;
}

/** What a view does with links to other documents. */
export interface DocumentLinking {
	/** Documents with these letters in the title, of the whole library. */
	search(query: string): Promise<readonly DocumentSummary[]>;
	open(id: string): void;
	/**
	 * Opens the document that `[[title]]` means. When several have the title the owner chooses, at `at`; when none has, it is created.
	 * `settle` gets the document first, to write the link by its id.
	 */
	follow(title: string, at: DOMRect, settle?: (target: { id: string; title: string }) => void): void;
}

/** The server keeps no index of links: an older one, or none that can be reached. */
export const hasNoIndex = (error: unknown): boolean =>
	error instanceof DocumentError && (error.code === "unavailable" || error.code === "not_found");

/** Undefined until the server has answered, and for good when it has no folders. Everything about folders is left out then. */
export const useFolders = (client: DocumentsClient): readonly DocumentFolder[] | undefined =>
	useQuery({
		queryKey: [...LIST_KEY, "folders"],
		queryFn: () => client.listFolders(),
		retry: false,
		networkMode: "always",
		refetchOnReconnect: "always",
	}).data;

export const useDocumentGraph = (client: DocumentsClient, enabled = true): UseQueryResult<DocumentGraph> =>
	useQuery({
		queryKey: GRAPH_KEY,
		queryFn: () => client.graph(),
		enabled,
		retry: false,
		refetchOnMount: "always",
		networkMode: "always",
		refetchOnReconnect: "always",
		refetchInterval: ({ state }) => (state.data?.backfillPending ? BACKFILL_MS : false),
	});

export const useLinksOf = (client: DocumentsClient, id: string, depth: 1 | 2): UseQueryResult<DocumentLinks> =>
	useQuery({
		queryKey: [...LINKS_KEY, id, depth],
		queryFn: () => client.links(id, { depth }),
		retry: false,
		refetchOnMount: "always",
		networkMode: "always",
	});

export function libraryChanged(queries: QueryClient): void {
	for (const queryKey of [LIST_KEY, GRAPH_KEY, LINKS_KEY]) void queries.invalidateQueries({ queryKey });
}

/** The document itself does not know where it is filed; its place in the library does. Undefined when that cannot be asked. */
export async function folderOf(client: DocumentsClient, id: string): Promise<string | undefined> {
	try {
		const { neighbors } = await client.links(id, { depth: 1 });
		return neighbors?.nodes.find((node) => node.id === id)?.folder;
	} catch (error) {
		if (hasNoIndex(error)) return undefined;
		throw error;
	}
}

export const titleOf = ({ title }: Pick<DocumentMatch, "title">): string => title.trim() || "Untitled";

export interface FolderNode {
	path: string;
	name: string;
	/** Documents in it and below it, as the list filtered by it shows them. */
	count: number;
	children: FolderNode[];
}

/** The server names only folders with documents right in them. Those between are made from the paths. */
export function folderTree(folders: readonly DocumentFolder[]): FolderNode[] {
	const roots: FolderNode[] = [];
	const known = new Map<string, FolderNode>();
	for (const { path, count } of folders) {
		let siblings = roots;
		let at = "";
		for (const name of path.split("/")) {
			at = at ? `${at}/${name}` : name;
			let node = known.get(at);
			if (!node) {
				node = { path: at, name, count: 0, children: [] };
				known.set(at, node);
				siblings.push(node);
			}
			node.count += count;
			siblings = node.children;
		}
	}
	const sort = (nodes: FolderNode[]): FolderNode[] => {
		nodes.sort((a, b) => a.name.localeCompare(b.name));
		for (const { children } of nodes) sort(children);
		return nodes;
	};
	return sort(roots);
}

/** Where `folder` is after `from` became `to`. */
export const renamedFolder = (folder: string, from: string, to: string): string =>
	folder === from || folder.startsWith(`${from}/`) ? (to + folder.slice(from.length)).replace(/^\//, "") : folder;
