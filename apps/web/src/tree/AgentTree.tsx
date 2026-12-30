import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { useNavigate } from "react-router";
import { CostDot } from "../components/CostDot";
import { Icon } from "../components/icons";
import { useScrollRoot } from "../components/Layout";
import { PikaLink as Link } from "../components/PikaLink";
import { Badge, Callout, cn, ErrorState } from "../components/ui";
import { useApi } from "../lib/api";
import { costStep, formatCost, formatCount, formatDateTime, formatDuration, plural, totalTokens } from "../lib/format";
import { useViewState } from "../lib/viewState";
import { useScrollMargin } from "../lib/virtual";
import { useFamily } from "./data";
import { continuesAt, defaultExpanded, expandAll, familyTotals, visibleRows, type FamilyNode, type FamilyTree } from "./model";
import { KindBullet } from "../trace/parts";
import { Caret, KIND_CLASSES, KindPill, lineTones, rowLabel, TreeLines, TreeStub, type Kind } from "./parts";
import { AgentTreeSkeleton } from "./Skeleton";

/** Fixed row height matching `h-7` (28px) so `@tanstack/react-virtual` needs no per-row DOM measurement. */
const TREE_ROW_HEIGHT = 28;

/** Narrower pages drop the tokens column, then the timeline and subtree columns; see `WIDE` and `WIDEST`. */
const GRID =
	"grid items-center gap-x-3 grid-cols-[minmax(240px,1fr)_64px_68px] lg:grid-cols-[minmax(260px,3fr)_minmax(140px,2fr)_68px_68px_76px] xl:grid-cols-[minmax(280px,3fr)_minmax(160px,2fr)_72px_72px_72px_80px]";
const WIDE = "hidden lg:block";
const WIDEST = "hidden xl:block";
/** Half a row's height: where its caret and its branch meet. */
const ROW_ELBOW = 14;
/** A branch ends at its row's caret, or past a leaf's empty caret column, just before its tag. */
const CARET_REACH = 2;
const LEAF_REACH = 20;

function sessionPath(id: string, view: string): string {
	return `/s/${encodeURIComponent(id)}?view=${view}`;
}

function TimelineBar({ node, family, kind }: { node: FamilyNode; family: FamilyTree; kind: Kind }) {
	const span = family.span;
	if (!span || node.start === undefined || node.end === undefined) return <span className={cn("h-[6px]", WIDE)} />;
	const length = Math.max(1, span.end - span.start);
	const left = ((node.start - span.start) / length) * 100;
	const width = Math.max(0.6, ((node.end - node.start) / length) * 100);
	const title = `${formatDateTime(node.start)} – ${formatDateTime(node.end)} · ${formatDuration(node.end - node.start)}${node.live ? " · live" : ""}`;
	return (
		<span className="relative hidden h-[6px] bg-hover lg:block" title={title} data-tree-bar="">
			<span
				className={cn("absolute inset-y-0", KIND_CLASSES[kind].bar)}
				style={{ left: `${Math.min(left, 99.4)}%`, width: `${Math.min(width, 100 - Math.min(left, 99.4))}%` }}
			/>
		</span>
	);
}

function Num({ children, title, className }: { children: string; title?: string; className?: string }) {
	return (
		<span className={cn("tnum truncate text-right text-meta", className)} title={title}>
			{children}
		</span>
	);
}

interface RowProps {
	node: FamilyNode;
	/** From `continuesAt`. */
	lines: boolean[];
	family: FamilyTree;
	current: boolean;
	open: boolean;
	focused: boolean;
	style?: CSSProperties;
	virtualIndex?: number;
	register: (id: string, element: HTMLElement | null) => void;
	onToggle: (id: string) => void;
	onFocus: (id: string) => void;
}

function TreeRow({ node, lines, family, current, open, focused, style, virtualIndex, register, onToggle, onFocus }: RowProps) {
	const { kind, type, description } = rowLabel(node);
	const expandable = node.children.length > 0;
	const tokens = totalTokens(node.session.tokens);
	const tones = lineTones(family, node);
	return (
		<div
			ref={(element) => register(node.id, element)}
			role="treeitem"
			aria-level={node.depth + 1}
			aria-expanded={expandable ? open : undefined}
			aria-current={current ? "page" : undefined}
			aria-label={`${type}: ${description}`}
			tabIndex={focused ? 0 : -1}
			onFocus={() => onFocus(node.id)}
			style={style}
			className={cn(
				GRID,
				style && "absolute top-0 left-0 w-full",
				"group h-7 border-b border-line px-2 text-ui outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-blue-glyph",
				current ? "bg-hover font-medium" : "hover:bg-hover",
			)}
			data-index={virtualIndex}
			data-tree-node={node.id}
			data-depth={node.depth}
			data-current={current ? "" : undefined}
		>
			<span className="flex h-full min-w-0 items-center gap-1.5">
				<span className="flex h-full shrink-0">
					<TreeLines continues={lines} elbow={ROW_ELBOW} reach={expandable ? CARET_REACH : LEAF_REACH} tones={tones} />
					<span className="relative flex w-[18px] items-center">
						{expandable && <Caret open={open} onClick={() => onToggle(node.id)} />}
						{expandable && open && <TreeStub from={ROW_ELBOW + 7} tone={tones.stub} />}
					</span>
				</span>
				{kind === "subagent" && <KindBullet family="agent" />}
				<KindPill kind={kind}>{type}</KindPill>
				{current ? (
					<span className="min-w-0 truncate font-medium" title={node.session.title || description}>
						{description}
					</span>
				) : (
					<Link
						to={sessionPath(node.id, "agents")}
						tabIndex={-1}
						className="min-w-0 truncate underline decoration-transparent underline-offset-[3px] hover:decoration-ink"
						title={node.session.title || description}
						data-tree-link=""
					>
						{description}
					</Link>
				)}
				{expandable && !open && (
					<span className="tnum shrink-0 text-meta text-muted" title={`${plural(node.descendants, "session")} below`} data-tree-hidden="">
						+{formatCount(node.descendants)}
					</span>
				)}
				{current && (
					<span className="shrink-0 text-meta text-muted" data-this-session="">
						this session
					</span>
				)}
				{node.live && (
					<span className="shrink-0" data-live="">
						<Badge variant="green">live</Badge>
					</span>
				)}
				<Link
					to={sessionPath(node.id, "trajectory")}
					tabIndex={-1}
					title="Open the trajectory"
					aria-label="Open the trajectory"
					className="ml-auto inline-flex size-[18px] shrink-0 items-center justify-center rounded-sm text-muted opacity-0 group-hover:opacity-100 hover:bg-hover hover:text-ink focus-visible:opacity-100"
					data-open-trajectory=""
				>
					<Icon name="external" size={14} />
				</Link>
			</span>
			<TimelineBar node={node} family={family} kind={kind} />
			<Num>{formatDuration(node.session.durationMs)}</Num>
			<Num title={tokens.toLocaleString("en-US")} className={WIDEST}>
				{formatCount(tokens)}
			</Num>
			<span className="flex min-w-0 items-center justify-end gap-1.5">
				{costStep(node.session.cost, "session") > 0 && <CostDot cost={node.session.cost} scale="session" />}
				<Num className={costStep(node.session.cost, "session") === 0 ? "text-subtle" : undefined}>{formatCost(node.session.cost)}</Num>
			</span>
			<span className={cn("tnum truncate text-right text-meta text-muted", WIDE)} data-tree-subtree="">
				{expandable ? formatCost(node.subtreeCost) : ""}
			</span>
		</div>
	);
}

/** The session's whole family, root first, with the current session marked. */
export function AgentTree({ sessionId }: { sessionId: string }) {
	const { tree, family } = useFamily(sessionId);
	if (family) return <TreeView sessionId={sessionId} family={family} />;
	if (tree.isError) {
		return (
			<div className="px-6">
				<ErrorState error={tree.error} onRetry={() => void tree.refetch()} />
			</div>
		);
	}
	return <AgentTreeSkeleton />;
}

function TreeView({ sessionId, family }: { sessionId: string; family: FamilyTree }) {
	"use no memo";
	const navigate = useNavigate();
	const api = useApi();
	// Unset until the reader expands or collapses something, so the default follows the data.
	const [stored, setExpanded] = useViewState<string[] | null>("agent-tree:expanded", null);
	const expanded = useMemo(() => (stored ? new Set(stored) : defaultExpanded(family, sessionId)), [stored, family, sessionId]);
	const rows = useMemo(() => visibleRows(family, expanded), [family, expanded]);
	const rowIndexById = useMemo(() => new Map(rows.map((row, index) => [row.id, index])), [rows]);
	const totals = useMemo(() => familyTotals(family), [family]);
	const rowElements = useRef(new Map<string, HTMLElement>());
	const pendingFocus = useRef<string | null>(null);
	const register = (id: string, element: HTMLElement | null) => {
		if (element) {
			rowElements.current.set(id, element);
			if (pendingFocus.current === id) {
				pendingFocus.current = null;
				element.focus();
			}
		} else {
			rowElements.current.delete(id);
		}
	};
	const [focusedId, setFocusedId] = useState(sessionId);
	const focused = rowIndexById.has(focusedId) ? focusedId : (rowIndexById.has(sessionId) ? sessionId : rows[0]?.id);

	const scrollRoot = useScrollRoot();
	const listRef = useRef<HTMLDivElement>(null);
	const scrollMargin = useScrollMargin(listRef, scrollRoot);
	const virtualizer = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scrollRoot,
		estimateSize: () => TREE_ROW_HEIGHT,
		overscan: 12,
		scrollMargin,
		useFlushSync: false,
		getItemKey: (index) => rows[index]?.id ?? index,
	});
	const virtualItems = virtualizer.getVirtualItems();

	const scrolled = useRef(false);
	useEffect(() => {
		if (scrolled.current) return;
		scrolled.current = true;
		const index = rowIndexById.get(sessionId);
		if (index !== undefined) virtualizer.scrollToIndex(index, { align: "auto" });
		const element = rowElements.current.get(sessionId);
		if (element && typeof element.scrollIntoView === "function") element.scrollIntoView({ block: "nearest" });
	}, [sessionId, rowIndexById, virtualizer]);

	const setOpen = (id: string, open: boolean) => {
		const next = new Set(expanded);
		if (open) next.add(id);
		else next.delete(id);
		setExpanded([...next]);
	};
	const toggle = (id: string) => setOpen(id, !expanded.has(id));
	const focusRow = (id: string | undefined) => {
		if (!id) return;
		setFocusedId(id);
		const index = rowIndexById.get(id);
		if (index !== undefined) virtualizer.scrollToIndex(index, { align: "auto" });
		const element = rowElements.current.get(id);
		if (element) {
			pendingFocus.current = null;
			element.focus();
		} else {
			pendingFocus.current = id;
		}
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const index = focused !== undefined ? (rowIndexById.get(focused) ?? -1) : -1;
		const node = rows[index];
		if (!node) return;
		const open = expanded.has(node.id);
		switch (event.key) {
			case "ArrowDown":
				focusRow(rows[Math.min(rows.length - 1, index + 1)]?.id);
				break;
			case "ArrowUp":
				focusRow(rows[Math.max(0, index - 1)]?.id);
				break;
			case "Home":
				focusRow(rows[0]?.id);
				break;
			case "End":
				focusRow(rows[rows.length - 1]?.id);
				break;
			case "ArrowRight":
				if (node.children.length === 0) return;
				if (open) focusRow(node.children[0]);
				else setOpen(node.id, true);
				break;
			case "ArrowLeft":
				if (node.children.length > 0 && open) setOpen(node.id, false);
				else focusRow(node.parentId);
				break;
			case "Enter":
				if (node.id === sessionId) return;
				navigate(`${api.publicView ? "/public" : ""}${sessionPath(node.id, "agents")}`);
				break;
			default:
				return;
		}
		event.preventDefault();
	};

	const button = "inline-flex h-6 items-center rounded-sm px-1.5 text-meta text-muted hover:bg-hover hover:text-ink";
	return (
		<div className="px-6 pt-3 pb-8" data-agent-tree="">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<span className="tnum text-ui text-muted" data-tree-summary="">
					{plural(totals.sessions, "session")} · {plural(totals.levels, "level")} · {formatCost(totals.cost)} · {formatCount(totals.tokens)} tokens across the tree
				</span>
				<span className="ml-auto flex items-center gap-0.5">
					<button type="button" className={button} onClick={() => setExpanded([...expandAll(family)])}>
						Expand all
					</button>
					<button type="button" className={button} onClick={() => setExpanded([])}>
						Collapse all
					</button>
				</span>
			</div>
			{family.truncated && (
				<div className="mt-2" data-tree-truncated="">
					<Callout title="Only part of this family is shown">
						<div className="text-ui">Only the first 2,000 sessions, at most 32 levels deep, are listed; the rest of the tree was left out.</div>
					</Callout>
				</div>
			)}
			{/* The header scrolls with the rows when even the narrowest grid does not fit. */}
			<div className="mt-2 overflow-x-auto">
				<div className={cn(GRID, "h-7 border-b border-line bg-sidebar/60 px-2 text-meta font-medium text-muted")} aria-hidden="true">
					<span>Session</span>
					<span className={WIDE}>Timeline</span>
					<span className="text-right">Duration</span>
					<span className={cn("text-right", WIDEST)}>Tokens</span>
					<span className="text-right">Cost</span>
					<span className={cn("text-right", WIDE)}>Subtree</span>
				</div>
				<div
					ref={listRef}
					role="tree"
					aria-label="Agent tree"
					onKeyDown={onKeyDown}
					className="relative"
					style={{ height: virtualizer.getTotalSize() }}
					data-virtual-list=""
				>
					{virtualItems.map((item) => {
						const node = rows[item.index];
						if (!node) return null;
						return (
							<TreeRow
								key={item.key}
								node={node}
								lines={continuesAt(family, node)}
								family={family}
								current={node.id === sessionId}
								open={expanded.has(node.id)}
								focused={node.id === focused}
								virtualIndex={item.index}
								style={{ transform: `translateY(${item.start - scrollMargin}px)` }}
								register={register}
								onToggle={toggle}
								onFocus={setFocusedId}
							/>
						);
					})}
				</div>
			</div>
		</div>
	);
}
