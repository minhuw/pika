/** One graph with everything to look around in it: for the whole library, and for the neighborhood of a document. */
import type { GraphNodeInput, GraphView } from "@pika/docs-canvas/graph";
import { useVirtualizer } from "@tanstack/react-virtual";
import { CircleDashed, FileQuestion, List, Maximize, Minus, Plus } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { uiIcon } from "../components/icons";
import { Button, cn, IconButton } from "../components/ui";
import { usePhoneViewport } from "../lib/phone";
import { useAppliedTheme } from "../lib/theme";
import { sanitize } from "../nodes/contract";
import { CLIPPED_REASON, type GraphTarget, type LibraryGraph } from "./graphModel";
import { GraphStage } from "./graphStage";
import { typeInfo } from "./typeInfo";

const ROW_PX = 28;
/** For a finger. */
const PHONE_ROW_PX = 44;
const LIST_PX = 260;
const LIST_PADDING_PX = 8;
const PAGE_STEP = 10;

const iconOf = ({ unresolved, docType }: GraphNodeInput) =>
	unresolved ? CircleDashed : (docType && typeInfo(docType)?.icon) || FileQuestion;
const linksText = (count: number): string => (count === 1 ? "1 link" : `${count} links`);

export function GraphCanvas({
	name,
	label,
	graph,
	shown,
	scope,
	center,
	ground = "page",
	search = "",
	onOpen,
	children,
}: {
	/** The places of the nodes are kept under it. */
	name: string;
	label: string;
	/** All that is laid out. Filters hide a part of it, and move nothing. */
	graph: LibraryGraph;
	shown: GraphView;
	/** Another one brings what is shown into view. */
	scope: string;
	center?: string;
	ground?: "page" | "float";
	/** Words of a title: they lead through the list. */
	search?: string;
	onOpen: (key: string, at: DOMRect) => void;
	/** Over the upper left corner. */
	children?: ReactNode;
}) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const stage = useRef<GraphStage | undefined>(undefined);
	const theme = useAppliedTheme();
	const phone = usePhoneViewport();
	const [selected, setSelected] = useState<string | null>(null);
	const [pinned, setPinned] = useState<ReadonlySet<string>>(new Set());
	const [listOpen, setListOpen] = useState(false);
	const open = useRef(onOpen);
	useEffect(() => {
		open.current = onOpen;
	});
	useEffect(() => {
		const made = new GraphStage(canvas.current!, name, {
			select: setSelected,
			open: (key, at) => open.current(key, at),
			pinned: setPinned,
		});
		stage.current = made;
		return () => {
			stage.current = undefined;
			made.dispose();
		};
	}, [name]);
	// In this order: what is shown is a part of the graph. After a new name, the new stage has neither.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `name` makes a new stage
	useEffect(() => stage.current?.setTheme(theme, ground), [theme, ground, name]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `name` makes a new stage
	useEffect(() => stage.current?.setGraph(graph), [graph, name]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `name` makes a new stage
	useEffect(() => stage.current?.show({ view: shown, scope, selected, center }), [shown, scope, selected, center, graph, name]);

	const node = selected === null ? undefined : shown.nodes.find(({ id }) => id === selected);
	const isSearching = search.trim() !== "";
	const openKey = (key: string) => onOpen(key, stage.current?.rectOf(key) ?? new DOMRect());
	return (
		<div className="@container relative flex min-h-0 min-w-0 flex-1" data-graph={name}>
			<div className="relative min-h-0 min-w-0 flex-1">
				<canvas
					ref={canvas}
					role="img"
					aria-label={`${label}: ${shown.nodes.length} ${shown.nodes.length === 1 ? "node" : "nodes"}, ${linksText(shown.edges.length)}. The list of documents has the same.`}
					className="absolute inset-0 size-full touch-none"
				/>
				{children && <div className="absolute top-3 left-3 flex max-w-[calc(100%-64px)] flex-wrap items-center gap-2">{children}</div>}
				{/* What is searched for is found in the list, so it stays then. */}
				{!isSearching && (
					<div className="absolute top-3 right-3">
						<IconButton
							label="List of documents"
							variant="secondary"
							className="max-sm:size-11"
							aria-pressed={listOpen}
							onClick={() => setListOpen(!listOpen)}
							data-graph-list-toggle=""
						>
							<List {...uiIcon()} />
						</IconButton>
					</div>
				)}
				<div className="absolute right-3 bottom-3 flex flex-col gap-1" role="group" aria-label="Zoom">
					<IconButton label="Zoom in" variant="secondary" className="max-sm:size-11" onClick={() => stage.current?.zoom(1)}>
						<Plus {...uiIcon()} />
					</IconButton>
					<IconButton label="Zoom out" variant="secondary" className="max-sm:size-11" onClick={() => stage.current?.zoom(-1)}>
						<Minus {...uiIcon()} />
					</IconButton>
					<IconButton
						label="Show all"
						variant="secondary"
						className="max-sm:size-11"
						onClick={() => stage.current?.fit()}
						data-graph-fit=""
					>
						<Maximize {...uiIcon()} />
					</IconButton>
				</div>
				{node && (
					<NodeCard
						node={node}
						links={shown.degrees.get(node.id) ?? 0}
						isPinned={pinned.has(node.id)}
						target={graph.targets.get(node.id)}
						onUnpin={() => stage.current?.unpin(node.id)}
						onOpen={() => openKey(node.id)}
					/>
				)}
			</div>
			{(listOpen || isSearching) && (
				<NodeList
					key={phone ? "phone" : "wide"}
					rowPx={phone ? PHONE_ROW_PX : ROW_PX}
					hasCard={node !== undefined}
					shown={shown}
					targets={graph.targets}
					search={search}
					selected={selected}
					onSelect={(key) => {
						setSelected(key);
						stage.current?.lookAt(key);
					}}
					onOpen={openKey}
				/>
			)}
		</div>
	);
}

/** What is said of a title without a document, and what pressing it does. */
const MISSING = {
	missing: { fact: "Not created", action: "Create" },
	several: { fact: "Several documents", action: "Choose…" },
	deleted: { fact: "Deleted", action: undefined },
	clipped: { fact: CLIPPED_REASON, action: undefined },
} as const;

/** What is known of the selected node, and what can be done with it. */
function NodeCard({
	node,
	links,
	isPinned,
	target,
	onUnpin,
	onOpen,
}: {
	node: GraphNodeInput;
	links: number;
	isPinned: boolean;
	target: GraphTarget | undefined;
	onUnpin: () => void;
	onOpen: () => void;
}) {
	const Icon = iconOf(node);
	const state = target && "state" in target ? target.state : undefined;
	const missing = state && MISSING[state];
	const action = missing ? missing.action : "Open";
	const facts = [missing ? missing.fact : node.folder, linksText(links)].filter(Boolean).join(" · ");
	const tags = (node.tags ?? []).map((tag) => `#${tag}`).join(" ");
	return (
		<div
			className="surface-popover absolute bottom-3 left-3 w-[280px] max-w-[calc(100%-64px)] px-3 py-2"
			role="group"
			aria-label="Selected"
			data-graph-selected={node.id}
		>
			<div className="flex min-w-0 items-center gap-2">
				<Icon {...uiIcon(14)} className="shrink-0 text-muted" />
				<span className="min-w-0 truncate text-ui font-medium text-ink" title={sanitize(node.title)}>
					{sanitize(node.title)}
				</span>
			</div>
			{/* A reason is read to its end. */}
			<p className={cn("mt-0.5 text-meta text-subtle", state !== "clipped" && "truncate")}>{sanitize(facts)}</p>
			{tags && <p className="truncate text-meta text-subtle">{sanitize(tags)}</p>}
			<div className="mt-2 flex items-center gap-1.5">
				{action && (
					<Button type="button" size="xs" variant="secondary" onClick={onOpen} data-graph-open="">
						{action}
					</Button>
				)}
				{isPinned && (
					<Button type="button" size="xs" variant="ghost" onClick={onUnpin} data-graph-unpin="">
						Unpin
					</Button>
				)}
			</div>
		</div>
	);
}

/**
 * The same nodes in words, for the keyboard and for screen readers, which cannot reach the canvas. Arrows choose a node and bring it
 * into view; Enter opens it.
 */
function NodeList({
	rowPx,
	hasCard,
	shown,
	targets,
	search,
	selected,
	onSelect,
	onOpen,
}: {
	rowPx: number;
	/** In a narrow window the list ends above the card of the selected node, which has the button that opens it. */
	hasCard: boolean;
	shown: GraphView;
	targets: LibraryGraph["targets"];
	search: string;
	selected: string | null;
	onSelect: (key: string) => void;
	onOpen: (key: string) => void;
}) {
	"use no memo";
	const scroller = useRef<HTMLDivElement>(null);
	/** A press chooses its own row. With the keyboard the list begins at the first. */
	const pressing = useRef(false);
	const id = useId();
	const rows = useMemo(() => {
		const words = search.trim().toLowerCase();
		const { compare } = new Intl.Collator();
		return shown.nodes.filter(({ title }) => title.toLowerCase().includes(words)).sort((a, b) => compare(a.title, b.title));
	}, [shown, search]);
	const current = rows.findIndex((node) => node.id === selected);
	const list = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scroller.current,
		estimateSize: () => rowPx,
		overscan: 8,
		paddingStart: LIST_PADDING_PX,
		paddingEnd: LIST_PADDING_PX,
		scrollPaddingStart: LIST_PADDING_PX,
		scrollPaddingEnd: LIST_PADDING_PX,
		// The effect below scrolls, and React cannot render at once in there.
		useFlushSync: false,
		initialRect: { width: LIST_PX, height: 20 * rowPx },
		// The chosen one is named by its id, so it has to be there wherever the list is scrolled to.
		rangeExtractor: ({ startIndex, endIndex, overscan, count }) => {
			const [from, to] = [Math.max(0, startIndex - overscan), Math.min(count - 1, endIndex + overscan)];
			const range = Array.from({ length: to - from + 1 }, (_, i) => from + i);
			if (current >= 0 && current < from) range.unshift(current);
			else if (current > to) range.push(current);
			return range;
		},
	});
	// The card of the first one chosen can make the list lower.
	const height = list.scrollRect?.height;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `height` changes what is in view
	useEffect(() => {
		if (current >= 0) list.scrollToIndex(current);
	}, [current, list, height]);
	const onKeyDown = (event: KeyboardEvent) => {
		const last = rows.length - 1;
		const to = {
			ArrowDown: current + 1,
			ArrowUp: current < 0 ? last : current - 1,
			PageDown: current + PAGE_STEP,
			PageUp: current - PAGE_STEP,
			Home: 0,
			End: last,
		}[event.key];
		const chosen = rows[current];
		if (to !== undefined && rows.length > 0) onSelect(rows[Math.max(0, Math.min(last, to))]!.id);
		else if (event.key === "Enter" && chosen) onOpen(chosen.id);
		else return;
		event.preventDefault();
	};
	return (
		<div
			className={cn(
				"flex w-[260px] shrink-0 flex-col border-l border-line bg-page @max-[560px]:absolute @max-[560px]:inset-y-0 @max-[560px]:left-0 @max-[560px]:z-10 @max-[560px]:w-[min(260px,calc(100%-68px))] @max-[560px]:border-r @max-[560px]:border-l-0",
				hasCard && "@max-[560px]:bottom-32 @max-[560px]:border-b",
			)}
			data-graph-list=""
		>
			{rows.length === 0 && (
				<p role="status" className="px-4 pt-3 text-meta text-subtle">
					Nothing has this title
				</p>
			)}
			<div
				ref={scroller}
				role="listbox"
				tabIndex={0}
				aria-label="Documents of the graph"
				aria-activedescendant={current >= 0 ? `${id}-${current}` : undefined}
				onKeyDown={onKeyDown}
				onPointerDown={() => {
					pressing.current = true;
				}}
				onPointerUp={() => {
					pressing.current = false;
				}}
				onFocus={({ target, currentTarget }) => {
					// A pressed row takes the focus, and would lose it for good once it is scrolled away.
					if (target !== currentTarget) return currentTarget.focus({ preventScroll: true });
					if (!pressing.current && current < 0 && rows[0]) onSelect(rows[0].id);
				}}
				className="min-h-0 flex-1 overflow-y-auto px-2 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph"
			>
				<div className="relative" role="presentation" style={{ height: list.getTotalSize() }}>
					{list.getVirtualItems().map(({ index, start }) => {
						const node = rows[index]!;
						const Icon = iconOf(node);
						const count = shown.degrees.get(node.id) ?? 0;
						const title = sanitize(node.title);
						const target = targets.get(node.id);
						const isClipped = target !== undefined && "state" in target && target.state === "clipped";
						const place = node.unresolved ? (isClipped ? CLIPPED_REASON : "not created") : node.folder && sanitize(node.folder);
						return (
							<div
								key={node.id}
								id={`${id}-${index}`}
								role="option"
								tabIndex={-1}
								aria-selected={index === current}
								aria-setsize={rows.length}
								aria-posinset={index + 1}
								aria-label={[title, place, linksText(count)].filter(Boolean).join(", ")}
								onClick={() => onSelect(node.id)}
								onDoubleClick={() => onOpen(node.id)}
								className={cn(
									"absolute inset-x-0 top-0 flex h-7 cursor-default max-sm:h-11 items-center gap-2 rounded-sm px-2 text-ui hover:bg-hover",
									node.unresolved ? "text-muted" : "text-ink",
									index === current && "bg-active",
								)}
								style={{ transform: `translateY(${start}px)` }}
								data-graph-node={node.id}
							>
								<Icon {...uiIcon(14)} className="shrink-0 text-muted" />
								<span className="min-w-0 flex-1 truncate">{title}</span>
								<span className="shrink-0 text-meta text-subtle tnum">{count}</span>
							</div>
						);
					})}
				</div>
			</div>
		</div>
	);
}
