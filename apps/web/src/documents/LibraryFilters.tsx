/** The filters that the list and the graph share: a menu of tags, and a chip for each one that is on. */
import type { DocumentsClient } from "@pika/documents";
import { Check, Folder, Hash, X } from "lucide-react";
import { useState } from "react";
import { uiIcon } from "../components/icons";
import {
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuTrigger,
	IconButton,
} from "../components/ui";
import { sanitize } from "../nodes/contract";
import { errorText } from "./hooks";
import { type DocumentFilter, useDocumentGraph } from "./library";

/** The names of all tags come with the graph, so they are asked for when the menu opens. */
export function TagMenu({
	client,
	filter,
	onFilter,
}: {
	client: DocumentsClient;
	filter: DocumentFilter;
	onFilter: (filter: DocumentFilter) => void;
}) {
	const [isOpen, setIsOpen] = useState(false);
	const graph = useDocumentGraph(client, isOpen);
	const tags = graph.data?.tags ?? [];
	const { tag, ...rest } = filter;
	return (
		<DropdownMenu open={isOpen} onOpenChange={setIsOpen}>
			<DropdownMenuTrigger render={<Button type="button" variant="secondary" size="md" className="max-sm:h-11" data-tag-menu="" />}>
				<Hash {...uiIcon(14)} />
				Tags
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="max-h-[min(400px,var(--available-height))]" aria-label="Filter by tag">
				{tags.map((item) => (
					<DropdownMenuItem
						key={item.tag}
						onClick={() => onFilter(item.tag === tag ? rest : { ...rest, tag: item.tag })}
						data-tag-filter={item.tag}
					>
						<DropdownMenuIcon>{item.tag === tag && <Check {...uiIcon(14)} />}</DropdownMenuIcon>
						<span className="min-w-0 truncate">#{sanitize(item.tag)}</span>
						<DropdownMenuHint className="ml-auto tnum">{item.count}</DropdownMenuHint>
					</DropdownMenuItem>
				))}
				{tags.length === 0 && (
					<DropdownMenuItem disabled>
						{graph.isError ? `Not available: ${errorText(graph.error)}` : graph.isPending ? "Loading tags…" : "No tags yet"}
					</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function FilterChips({ filter, onFilter }: { filter: DocumentFilter; onFilter: (filter: DocumentFilter) => void }) {
	const { folder, tag } = filter;
	const chips = [
		...(folder === undefined ? [] : [{ name: "folder", Icon: Folder, label: folder || "Unfiled", rest: tag === undefined ? {} : { tag } }]),
		...(tag === undefined ? [] : [{ name: "tag", Icon: Hash, label: tag, rest: folder === undefined ? {} : { folder } }]),
	];
	if (chips.length === 0) return null;
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-1.5" role="group" aria-label="Filters">
			{chips.map(({ name, Icon, label, rest }) => (
				<span
					key={name}
					className="inline-flex h-6 max-w-[280px] min-w-0 items-center gap-1 rounded-xs bg-soft pl-1.5 text-meta text-ink"
					data-filter-chip={name}
				>
					<Icon {...uiIcon(14)} className="shrink-0 text-muted" />
					<span className="min-w-0 truncate">{sanitize(label)}</span>
					<IconButton
						label={`Show all, not only ${sanitize(label)}`}
						variant="ghost"
						size="icon-xs"
						className="rounded-xs"
						onClick={() => onFilter(rest)}
					>
						<X {...uiIcon(14)} />
					</IconButton>
				</span>
			))}
		</div>
	);
}
