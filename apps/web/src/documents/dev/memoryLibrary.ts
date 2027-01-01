/**
 * Folders, links, tags, and the graph for the documents in memory, which have none of their own. Answers are made anew from the texts
 * each time, by the rules of `LibraryDO`. For the development page and for tests.
 */
import { type DocumentLink, extractDocumentReferences, sourceOf } from "@pika/docs-text";
import {
	DocumentError,
	type DocumentGraph,
	type DocumentGraphEdge,
	type DocumentLinks,
	type DocumentSummary,
	type DocumentsClient,
	normalizeFolder,
	normalizeTitle,
} from "@pika/documents";
import type { MemoryDocuments } from "@pika/documents/memory";

/** Of what a link says, as `link-index.ts` of the server stores it. Which title it means is told by all of its characters. */
const shownTitle = ({ targetTitle, alias }: DocumentLink): string =>
	(targetTitle ?? alias ?? "").slice(0, 160).replace(/[\ud800-\udbff]$/, "");

export interface MemoryLibrary {
	client: DocumentsClient;
	/** Files a document without telling anybody. */
	file(id: string, folder: string): void;
	folderOf(id: string): string;
}

export function withLibrary(memory: MemoryDocuments): MemoryLibrary {
	const { client } = memory;
	const folders = new Map<string, string>();
	const past = new Map<string, string[]>();
	const listeners = new Set<() => void>();
	const changed = () => {
		for (const listener of [...listeners]) listener();
	};
	const folderOf = (id: string) => folders.get(id) ?? "";
	const all = async (): Promise<DocumentSummary[]> => {
		const items: DocumentSummary[] = [];
		let cursor: string | undefined;
		do {
			const page = await client.list({ limit: 200, ...(cursor ? { cursor } : {}) });
			items.push(...page.items);
			cursor = page.next;
		} while (cursor);
		return items;
	};
	const referencesOf = ({ id, type }: DocumentSummary) =>
		type === "text" ? extractDocumentReferences(sourceOf(memory.authority(id).doc).toString()) : { links: [], tags: [] };
	const isIn = (folder: string, wanted: string) => folder === wanted || (wanted !== "" && folder.startsWith(`${wanted}/`));
	const matchesOf = (items: readonly DocumentSummary[], title: string) => {
		const norm = normalizeTitle(title);
		const match =
			(matchedBy: "title" | "past_title") =>
			({ id, title: name, type }: DocumentSummary) => ({
				id,
				title: name,
				type,
				folder: folderOf(id),
				matchedBy,
			});
		const now = items.filter((item) => normalizeTitle(item.title) === norm).map(match("title"));
		return now.length > 0 ? now : items.filter(({ id }) => past.get(id)?.includes(norm)).map(match("past_title"));
	};
	const graph = async (): Promise<DocumentGraph> => {
		const items = await all();
		const byId = new Map(items.map((item) => [item.id, item]));
		const tags = new Map<string, number>();
		const unresolved = new Map<string, DocumentGraph["unresolved"][number]>();
		const edges = new Map<string, DocumentGraphEdge>();
		const nodes = items.map((item) => {
			const found = referencesOf(item);
			for (const tag of found.tags) tags.set(tag, (tags.get(tag) ?? 0) + 1);
			for (const link of found.links) {
				const matches =
					link.kind === "unresolved"
						? matchesOf(items, link.targetTitle)
						: [byId.get(link.targetDocId)].filter((item) => item !== undefined);
				const target = matches.length === 1 ? matches[0]!.id : undefined;
				if (target === item.id) continue;
				const title = shownTitle(link) || "Untitled";
				const end = target ?? normalizeTitle(link.targetTitle ?? title);
				const key = JSON.stringify([item.id, target !== undefined, end]);
				if (edges.has(key)) continue;
				edges.set(key, { source: item.id, target: end, resolved: target !== undefined });
				if (target !== undefined) continue;
				const known = unresolved.get(end);
				if (known) known.count += 1;
				else unresolved.set(end, { title, normTitle: end, count: 1, ...(matches.length > 1 ? { ambiguous: true as const } : {}) });
			}
			return { id: item.id, title: item.title, type: item.type, folder: folderOf(item.id), tags: found.tags, updatedAt: item.updatedAt };
		});
		return {
			nodes,
			unresolved: [...unresolved.values()],
			edges: [...edges.values()],
			folders: foldersOf(items),
			tags: [...tags].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count),
			backfillPending: false,
		};
	};
	const foldersOf = (items: readonly DocumentSummary[]) => {
		const counts = new Map<string, number>();
		for (const { id } of items) if (folderOf(id)) counts.set(folderOf(id), (counts.get(folderOf(id)) ?? 0) + 1);
		return [...counts].map(([path, count]) => ({ path, count })).sort((a, b) => (a.path < b.path ? -1 : 1));
	};
	const links = async (id: string, options?: { depth?: 1 | 2 }): Promise<DocumentLinks> => {
		const items = await all();
		const byId = new Map(items.map((item) => [item.id, item]));
		const own = byId.get(id);
		if (!own) throw new DocumentError("not_found", "The document does not exist");
		const { links: found, tags } = referencesOf(own);
		const targetOf = (link: (typeof found)[number]) => {
			if (link.kind === "resolved") return byId.get(link.targetDocId);
			const matches = matchesOf(items, link.targetTitle);
			return matches.length === 1 ? byId.get(matches[0]!.id) : undefined;
		};
		const { nodes, edges } = await graph();
		const near = new Map([[id, 0]]);
		for (let distance = 1; distance <= (options?.depth ?? 0); distance++) {
			const before = new Set(near.keys());
			for (const { source, target, resolved } of edges) {
				if (!resolved) continue;
				for (const [a, b] of [
					[source, target],
					[target, source],
				] as const)
					if (before.has(a) && !near.has(b)) near.set(b, distance);
			}
		}
		return {
			documentId: id,
			outgoing: found.map((link) => {
				const target = targetOf(link);
				const isAmbiguous = link.kind === "unresolved" && matchesOf(items, link.targetTitle).length > 1;
				return {
					resolved: target !== undefined,
					targetTitle: target?.title ?? shownTitle(link),
					snippet: link.snippet,
					...(target
						? { targetDocId: target.id, targetType: target.type, targetFolder: folderOf(target.id) }
						: link.targetDocId
							? { targetDocId: link.targetDocId }
							: {}),
					...(isAmbiguous ? { ambiguous: true as const } : {}),
					...(link.heading ? { heading: link.heading } : {}),
				};
			}),
			backlinks: items
				.filter((item) => item.id !== id)
				.flatMap((item) =>
					referencesOf(item)
						.links.filter((link) => targetOf(link)?.id === id)
						.map(({ snippet }) => ({ sourceDocId: item.id, title: item.title, type: item.type, folder: folderOf(item.id), snippet })),
				),
			tags,
			...(options?.depth && {
				neighbors: {
					nodes: [...near].map(([key, distance]) => ({ ...nodes.find((node) => node.id === key)!, distance })),
					edges: edges.filter(({ source, target, resolved }) => resolved && near.has(source) && near.has(target)),
				},
			}),
		};
	};
	return {
		file: (id, folder) => void folders.set(id, normalizeFolder(folder)),
		folderOf,
		client: {
			...client,
			async list(query = {}) {
				const { folder, tag, cursor, limit = 50, ...rest } = query;
				if (folder === undefined && tag === undefined) {
					const page = await client.list(query);
					return { ...page, items: page.items.map((item) => (folderOf(item.id) ? { ...item, folder: folderOf(item.id) } : item)) };
				}
				const words = rest.query?.toLowerCase() ?? "";
				const items = (await all()).filter(
					(item) =>
						item.title.toLowerCase().includes(words) &&
						(folder === undefined || isIn(folderOf(item.id), folder)) &&
						(tag === undefined || referencesOf(item).tags.includes(tag)),
				);
				return { items: items.slice(0, limit).map((item) => (folderOf(item.id) ? { ...item, folder: folderOf(item.id) } : item)) };
			},
			async rename(id, title, options) {
				const before = await client.get(id);
				const renamed = await client.rename(id, title, options);
				past.set(id, [...(past.get(id) ?? []), normalizeTitle(before.title)]);
				return renamed;
			},
			async setFolder(id, path) {
				await client.get(id);
				const folder = normalizeFolder(path);
				folders.set(id, folder);
				changed();
				return { id, folder };
			},
			listFolders: async () => foldersOf(await all()),
			async renameFolder(from, to) {
				const target = normalizeFolder(to);
				let updated = 0;
				for (const [id, folder] of folders) {
					if (!isIn(folder, from)) continue;
					folders.set(id, normalizeFolder(target + folder.slice(from.length)));
					updated += 1;
				}
				changed();
				return { updated };
			},
			resolveTitle: async (title) => matchesOf(await all(), title),
			links,
			graph,
			subscribeList(listener) {
				listeners.add(listener);
				const stop = client.subscribeList(listener);
				return () => {
					listeners.delete(listener);
					stop();
				};
			},
		},
	};
}
