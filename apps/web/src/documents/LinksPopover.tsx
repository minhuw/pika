/** What links here, what this document links to, its tags, and the graph around it. For documents of every type. */
import type { Backlink, DocumentsClient, DocumentType, OutgoingLink } from "@pika/documents";
import { CircleDashed, FileQuestion, Link2 } from "lucide-react";
import { type ReactNode, type RefObject, useMemo, useState } from "react";
import { uiIcon } from "../components/icons";
import {
	Button,
	Callout,
	cn,
	IconButton,
	Popover,
	PopoverContent,
	PopoverTrigger,
	Pressable,
	SegmentedControl,
	SkeletonLines,
} from "../components/ui";
import { tip } from "../nodes/chrome/Tooltips";
import { sanitize } from "../nodes/contract";
import { filterGraph } from "@pika/docs-canvas/graph";
import { GraphCanvas } from "./GraphCanvas";
import { CLIPPED_REASON, canFollow, documentKey, graphAround, stateOfLink, type UnresolvedState } from "./graphModel";
import { errorText } from "./hooks";
import { type DocumentLinking, hasNoIndex, useLinksOf } from "./library";
import { GroupHeading } from "./parts";
import { typeInfo } from "./typeInfo";

interface LinksProps {
	client: DocumentsClient;
	id: string;
	links: DocumentLinking;
	/** Absent where no list of documents is at hand. */
	onShowTag?: ((tag: string) => void) | undefined;
}

export function LinksPopover({
	open,
	onOpenChange,
	anchor,
	panelRef,
	finalFocus,
	...props
}: LinksProps & {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** On a phone and in a narrow bar the button is an item of a menu. */
	anchor?: RefObject<HTMLElement | null> | undefined;
	/** Takes the focus when the links are opened with the keyboard. */
	panelRef: RefObject<HTMLDivElement | null>;
	finalFocus: () => false;
}) {
	const [view, setView] = useState<"links" | "graph">("links");
	const close = () => onOpenChange(false);
	return (
		<Popover open={open} onOpenChange={onOpenChange}>
			{!anchor && (
				<PopoverTrigger
					render={
						<IconButton
							type="button"
							label="Links"
							size="icon-sm"
							variant="ghost"
							{...tip("Links")}
							className="data-popup-open:bg-active data-popup-open:text-ink"
							data-links-trigger=""
						/>
					}
				>
					<Link2 {...uiIcon()} />
				</PopoverTrigger>
			)}
			<PopoverContent
				anchor={anchor}
				align="end"
				sideOffset={6}
				initialFocus={(openType) => (openType === "keyboard" ? panelRef.current : false)}
				finalFocus={finalFocus}
				aria-label="Links"
				className={cn(
					"surface-popover flex flex-col overflow-hidden p-0",
					view === "graph"
						? "h-[min(480px,var(--available-height,480px))] w-[min(640px,calc(100vw-24px))]"
						: "max-h-[min(480px,var(--available-height,480px))] w-[min(340px,calc(100vw-24px))]",
				)}
				data-links-popover=""
			>
				<div ref={panelRef} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
					<div className="flex h-11 shrink-0 items-center border-b border-line px-3">
						<SegmentedControl
							label="View of the links"
							size="xs"
							variant="quiet"
							value={view}
							onChange={setView}
							options={[
								["links", "Links"],
								["graph", "Graph"],
							]}
						/>
					</div>
					{view === "links" ? <LinkLists {...props} close={close} /> : <LocalGraph {...props} close={close} />}
				</div>
			</PopoverContent>
		</Popover>
	);
}

function NoLinks({ error, retry }: { error: unknown; retry: () => void }) {
	return (
		<div className="p-3" role="alert" data-links-failed="">
			{hasNoIndex(error) ? (
				<Callout>Links are not available on this server.</Callout>
			) : (
				<Callout tone="red" title="The links could not be loaded">
					{errorText(error)}
					<Button type="button" size="sm" variant="outline" className="ml-2" onClick={retry}>
						Try again
					</Button>
				</Callout>
			)}
		</div>
	);
}

function LinkRow({
	type,
	title,
	folder,
	reason,
	snippet,
	onClick,
	...data
}: {
	/** Undefined: no document has this title. */
	type: DocumentType | undefined;
	title: string;
	folder?: string | undefined;
	/** Why it cannot be pressed. */
	reason?: string | undefined;
	snippet: string;
	onClick: ((at: DOMRect) => void) | undefined;
	"data-backlink"?: string;
	"data-outgoing"?: string;
}) {
	const Icon = type === undefined ? CircleDashed : (typeInfo(type)?.icon ?? FileQuestion);
	return (
		<li>
			<Pressable
				variant="row"
				disabled={!onClick}
				onClick={(event) => onClick?.(event.currentTarget.getBoundingClientRect())}
				className={cn(
					"items-start gap-2 rounded-sm px-2 py-1.5 not-disabled:hover:bg-hover focus-visible:-outline-offset-2",
					// Pale words would hide the reason.
					reason && "disabled:opacity-100 data-disabled:opacity-100",
				)}
				{...data}
			>
				<Icon {...uiIcon(14)} className="mt-[3px] shrink-0 text-muted" />
				<span className="min-w-0 flex-1">
					<span className="flex min-w-0 items-baseline gap-2">
						<span className={cn("min-w-0 truncate text-ui", type === undefined ? "text-muted" : "text-ink")}>
							{sanitize(title) || "Untitled"}
						</span>
						{folder && <span className="min-w-0 shrink-[2] truncate text-meta text-subtle">{sanitize(folder)}</span>}
					</span>
					{/* On its own line: beside a long title nothing would be left of it. */}
					{reason && <span className="block text-meta text-subtle">{reason}</span>}
					{snippet && <span className="line-clamp-2 text-meta break-words text-subtle">{sanitize(snippet)}</span>}
				</span>
			</Pressable>
		</li>
	);
}

/** Links of one document to another are one row; the text around the first is enough to tell them. */
function once<T>(items: readonly T[], keyOf: (item: T) => string): [string, T][] {
	const first = new Map<string, T>();
	for (const item of items) if (!first.has(keyOf(item))) first.set(keyOf(item), item);
	return [...first];
}
const outgoingKey = ({ resolved, targetDocId, targetTitle }: OutgoingLink): string =>
	JSON.stringify([resolved, targetDocId ?? null, targetDocId ? "" : targetTitle]);

const UNRESOLVED: Record<Exclude<UnresolvedState, "clipped">, string> = {
	missing: "Not created",
	several: "Several documents",
	deleted: "Deleted",
};

function LinkLists({ client, id, links, onShowTag, close }: LinksProps & { close: () => void }) {
	const query = useLinksOf(client, id, 1);
	if (!query.data) {
		return query.isError ? (
			<NoLinks error={query.error} retry={() => void query.refetch()} />
		) : (
			<div className="p-4" aria-busy="true">
				<SkeletonLines lines={3} />
			</div>
		);
	}
	const { backlinks, outgoing, tags, truncated } = query.data;
	const incoming = once<Backlink>(backlinks, ({ sourceDocId }) => sourceDocId);
	const leading = once<OutgoingLink>(outgoing, outgoingKey);
	const go = (next: string) => {
		close();
		links.open(next);
	};
	const outgoingRow = (key: string, link: OutgoingLink) => {
		const { resolved, targetDocId, targetTitle, targetType, targetFolder, snippet } = link;
		const row = { title: targetTitle, snippet, "data-outgoing": targetDocId ?? targetTitle };
		if (resolved && targetDocId)
			return <LinkRow key={key} {...row} type={targetType} folder={targetFolder} onClick={() => go(targetDocId)} />;
		const state = stateOfLink(link);
		// The link of a deleted document keeps the id, and its words need not be a title.
		const follow = (at: DOMRect) => {
			close();
			links.follow(targetTitle, at);
		};
		return (
			<LinkRow
				key={key}
				{...row}
				type={undefined}
				{...(state === "clipped" ? { reason: CLIPPED_REASON } : { folder: UNRESOLVED[state] })}
				onClick={canFollow(state) ? follow : undefined}
			/>
		);
	};
	const group = (name: string, count: number, none: string, rows: ReactNode) => (
		<section aria-label={name}>
			<GroupHeading count={count}>{name}</GroupHeading>
			{count > 0 ? <ul className="px-2">{rows}</ul> : <p className="px-4 pb-1 text-ui text-muted">{none}</p>}
		</section>
	);
	return (
		<div className="min-h-0 flex-1 overflow-y-auto pb-3" data-links-lists="">
			{group(
				"Backlinks",
				incoming.length,
				"Nothing links here",
				incoming.map(([key, { title, type, folder, snippet }]) => (
					<LinkRow key={key} type={type} title={title} folder={folder} snippet={snippet} onClick={() => go(key)} data-backlink={key} />
				)),
			)}
			{group(
				"Outgoing links",
				leading.length,
				"No links to documents",
				leading.map(([key, link]) => outgoingRow(key, link)),
			)}
			{tags.length > 0 && (
				<section aria-label="Tags">
					<GroupHeading>Tags</GroupHeading>
					<div className="flex flex-wrap gap-1 px-4 pt-1">
						{tags.map((tag) =>
							onShowTag ? (
								<Button
									key={tag}
									type="button"
									size="xs"
									variant="secondary"
									className="max-w-full rounded-xs px-1.5 font-normal"
									onClick={() => {
										close();
										onShowTag(tag);
									}}
									data-tag={tag}
								>
									<span className="truncate">#{sanitize(tag)}</span>
								</Button>
							) : (
								<span key={tag} className="inline-flex h-6 max-w-full items-center truncate rounded-xs bg-soft px-1.5 text-meta text-ink">
									#{sanitize(tag)}
								</span>
							),
						)}
					</div>
				</section>
			)}
			{truncated && <p className="px-4 pt-2 text-meta text-subtle">There are more links than can be shown.</p>}
		</div>
	);
}

function LocalGraph({ client, id, links, close }: LinksProps & { close: () => void }) {
	const [depth, setDepth] = useState<1 | 2>(1);
	const query = useLinksOf(client, id, depth);
	// The neighborhood stays on screen while the larger one is on its way.
	const [last, setLast] = useState(query.data);
	if (query.data && query.data !== last) setLast(query.data);
	const data = query.data ?? last;
	const graph = useMemo(() => data && graphAround(data), [data]);
	const shown = useMemo(() => graph && filterGraph(graph.nodes, graph.edges, {}), [graph]);
	if (query.isError && !query.data) return <NoLinks error={query.error} retry={() => void query.refetch()} />;
	if (!graph || !shown) {
		return (
			<p role="status" className="p-4 text-ui text-muted">
				Loading the graph…
			</p>
		);
	}
	return (
		<GraphCanvas
			name={`around:${id}`}
			label="Graph around this document"
			graph={graph}
			shown={shown}
			scope={String(data?.neighbors?.nodes.length)}
			center={documentKey(id)}
			ground="float"
			onOpen={(key, at) => {
				const target = graph.targets.get(key);
				if (!target || ("state" in target && !canFollow(target.state))) return;
				close();
				if ("id" in target) links.open(target.id);
				else links.follow(target.title, at);
			}}
		>
			<SegmentedControl
				label="Distance"
				size="xs"
				variant="quiet"
				value={depth === 1 ? "1" : "2"}
				onChange={(next) => setDepth(next === "1" ? 1 : 2)}
				options={[
					["1", "1 hop"],
					["2", "2 hops"],
				]}
				data-graph-depth={depth}
			/>
			{data?.truncated && <span className="rounded-xs bg-soft px-1.5 py-0.5 text-meta text-muted">Some neighbors are left out</span>}
		</GraphCanvas>
	);
}
