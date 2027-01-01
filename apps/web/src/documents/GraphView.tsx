/** The graph of the whole library: documents, the links between them, and the titles that are still to be written. */
import { filterGraph } from "@pika/docs-canvas/graph";
import type { DocumentsClient } from "@pika/documents";
import { useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { uiIcon } from "../components/icons";
import { Button, Callout, EmptyState, Input, Switch } from "../components/ui";
import { GraphCanvas } from "./GraphCanvas";
import { canFollow, graphOfLibrary } from "./graphModel";
import { errorText, isComposing } from "./hooks";
import { FilterChips, TagMenu } from "./LibraryFilters";
import { type DocumentFilter, hasNoIndex, LIST_KEY, useDocumentGraph } from "./library";
import { useDocumentLinking } from "./useDocumentLinking";

export function GraphView({
	client,
	filter,
	onFilter,
	onOpen,
}: {
	client: DocumentsClient;
	filter: DocumentFilter;
	onFilter: (filter: DocumentFilter) => void;
	onOpen: (id: string) => void;
}) {
	const id = useId();
	const query = useDocumentGraph(client);
	const [search, setSearch] = useState("");
	const [showOrphans, setShowOrphans] = useState(true);
	const [showUnresolved, setShowUnresolved] = useState(true);
	const { folder, tag } = filter;
	const queries = useQueryClient();
	// The list does this while it is there. Here it keeps the folders beside the graph up to date.
	useEffect(() => client.subscribeList(() => void queries.invalidateQueries({ queryKey: LIST_KEY })), [client, queries]);
	// What a link of the graph creates is filed where one is looking.
	const { links, chooser } = useDocumentLinking({ client, open: onOpen, folderForNew: async () => folder });
	const { data } = query;
	const graph = useMemo(() => data && graphOfLibrary(data), [data]);
	const shown = useMemo(() => {
		if (!graph) return undefined;
		// `filterGraph` takes an empty folder for none asked for.
		const nodes = folder === "" ? graph.nodes.filter((node) => !node.unresolved && !node.folder) : graph.nodes;
		return filterGraph(nodes, graph.edges, { ...(folder && { folder }), ...(tag !== undefined && { tag }), showOrphans, showUnresolved });
	}, [graph, folder, tag, showOrphans, showUnresolved]);

	if (!graph || !shown || !data) {
		return query.isError ? (
			<div className="p-8" role="alert">
				<Callout tone={hasNoIndex(query.error) ? "neutral" : "red"} title="The graph could not be loaded">
					{errorText(query.error)}
					<Button type="button" size="sm" variant="outline" className="ml-2" onClick={() => void query.refetch()}>
						Try again
					</Button>
				</Callout>
			</div>
		) : (
			<p role="status" className="p-8 text-ui text-muted">
				Loading the graph…
			</p>
		);
	}
	const notes = [
		data.backfillPending && "Still reading the links of older documents",
		data.truncated && "The oldest documents or links are left out",
		query.isError && "May be out of date",
	].filter(Boolean);
	const toggle = (label: string, value: boolean, change: (next: boolean) => void, name: string) => (
		<label htmlFor={`${id}-${name}`} className="flex h-7 shrink-0 items-center gap-2 text-ui text-muted">
			<Switch id={`${id}-${name}`} checked={value} onCheckedChange={change} data-graph-filter={name} />
			{label}
		</label>
	);
	return (
		<div className="flex min-h-0 flex-1 flex-col" data-graph-view="">
			<div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line px-4 py-2">
				<div className="relative w-[240px] max-w-full">
					<Search {...uiIcon(14)} className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-subtle" />
					<Input
						role="searchbox"
						value={search}
						placeholder="Find in the graph"
						aria-label="Find a document in the graph"
						spellCheck={false}
						onChange={(event) => setSearch(event.target.value)}
						onKeyDown={(event) => {
							if (isComposing(event)) return;
							if (event.key === "Escape" && search) setSearch("");
							// The list beside the graph has what was found, and goes on with the keys.
							else if (event.key === "ArrowDown" || event.key === "Enter")
								event.currentTarget.closest("[data-graph-view]")?.querySelector<HTMLElement>("[role=listbox]")?.focus();
							else return;
							event.preventDefault();
						}}
						className="pl-7 max-sm:h-11"
						data-graph-search=""
					/>
				</div>
				<TagMenu client={client} filter={filter} onFilter={onFilter} />
				{toggle("Without links", showOrphans, setShowOrphans, "orphans")}
				{/* What is not created has no folder and no tags. */}
				{folder === undefined && tag === undefined && toggle("Not created", showUnresolved, setShowUnresolved, "unresolved")}
				<FilterChips filter={filter} onFilter={onFilter} />
			</div>
			{shown.nodes.length === 0 ? (
				<EmptyState title={graph.nodes.length === 0 ? "No documents yet" : "Nothing fits these filters"}>
					{graph.nodes.length > 0 && (
						<Button
							type="button"
							variant="outline"
							className="mt-2"
							onClick={() => {
								onFilter({});
								setShowOrphans(true);
								setShowUnresolved(true);
							}}
						>
							Show all documents
						</Button>
					)}
				</EmptyState>
			) : (
				<GraphCanvas
					name="library"
					label="Graph of documents"
					graph={graph}
					shown={shown}
					scope={JSON.stringify([folder, tag, showOrphans, showUnresolved])}
					search={search}
					onOpen={(key, at) => {
						const target = graph.targets.get(key);
						if (!target) return;
						if ("id" in target) onOpen(target.id);
						else if (canFollow(target.state)) links?.follow(target.title, at);
					}}
				>
					{notes.length > 0 && (
						<span role="status" className="rounded-xs bg-soft px-1.5 py-0.5 text-meta text-muted" data-graph-note="">
							{notes.join(" · ")}
						</span>
					)}
				</GraphCanvas>
			)}
			{chooser}
		</div>
	);
}
