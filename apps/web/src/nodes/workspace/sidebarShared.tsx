import { X } from "lucide-react";
import { type MutableRefObject, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { cn, IconButton } from "../../components/ui";
import { tip } from "../chrome/Tooltips";
import type { PageCommands } from "../keys";
import { threadPlace, useHasDraft } from "../message-drafts";

export const HOVER_ACTIONS_CLASS =
	"pointer-events-none flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100";

/** What stands at the end of a row. The actions cover it on hover, and nothing moves. */
export const ROW_END = "shrink-0 text-right text-meta text-subtle tnum group-has-[:focus-visible]:opacity-0 group-hover:opacity-0";

/** Said in the row of a conversation for which something is written and not sent. */
export function RowDraft({ node, conversation, className = ROW_END }: { node: string; conversation: string; className?: string }) {
	const hasDraft = useHasDraft(node, conversation);
	return hasDraft ? (
		<span className={className} data-agent-draft="">
			Draft
		</span>
	) : null;
}

/** For rows without actions, where nothing covers the word. */
export function ThreadDraft({ threadKey }: { threadKey: string }) {
	return <RowDraft {...threadPlace(threadKey)} className="shrink-0 font-sans text-meta text-subtle" />;
}

/** Shared expand-on-demand sidebar filter state + `rail.filter`/`rail.find` shortcut wiring (`AgentRail`, `ConversationsSidebar`). */
export function useSidebarSearch(commands?: MutableRefObject<PageCommands>) {
	const [query, setQuery] = useState("");
	const [open, setOpen] = useState(false);
	const focusRequestedRef = useRef(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const shown = open || query.length > 0;

	const openSearch = useCallback(() => {
		focusRequestedRef.current = true;
		setOpen(true);
		if (inputRef.current) {
			focusRequestedRef.current = false;
			inputRef.current.focus();
			inputRef.current.select();
		}
	}, []);

	useEffect(() => {
		if (shown && focusRequestedRef.current && inputRef.current) {
			focusRequestedRef.current = false;
			inputRef.current.focus();
			inputRef.current.select();
		}
	}, [shown]);

	useEffect(() => {
		const bag = commands?.current;
		if (!bag) return;
		bag["rail.filter"] = openSearch;
		bag["rail.find"] = openSearch;
		return () => {
			if (bag["rail.filter"] === openSearch) delete bag["rail.filter"];
			if (bag["rail.find"] === openSearch) delete bag["rail.find"];
		};
	}, [commands, openSearch]);

	return { query, setQuery, open, setOpen, inputRef, openSearch };
}

/** Shared 120ms hover/focus debounced thread prefetch hook (`AgentRail`, `ConversationsSidebar`). */
export function useDebouncedAgentPrefetch(onPrefetchAgent?: (nodeId: string, agentId: string) => void) {
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const cancel = useCallback(() => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	}, []);

	const schedule = useCallback(
		(nodeId: string, agentId: string, enabled = true) => {
			cancel();
			if (!onPrefetchAgent || !enabled) return;
			timerRef.current = setTimeout(() => {
				timerRef.current = null;
				onPrefetchAgent(nodeId, agentId);
			}, 120);
		},
		[cancel, onPrefetchAgent],
	);

	useEffect(() => cancel, [cancel]);
	return { schedule, cancel };
}

/**
 * What the list below shows, with the actions on the whole list. A list that carries the name of its place does not
 * repeat it for the eye (`quiet`); without actions the row then takes no height.
 */
export function SidebarHeader({
	heading,
	quiet = false,
	headerAttr = "data-rail-header",
	right,
}: {
	heading: string;
	quiet?: boolean;
	headerAttr?: string;
	right?: ReactNode;
}) {
	return (
		<div className={cn("shrink-0", quiet && !right ? "sr-only" : "flex h-7 items-center gap-1 pr-2 pl-4")} {...{ [headerAttr]: "" }}>
			<h2 className={quiet ? "sr-only" : "min-w-0 flex-1 truncate text-meta font-medium text-subtle"} data-sidebar-heading="">
				{heading}
			</h2>
			{right && <div className="ml-auto flex shrink-0 items-center gap-0.5">{right}</div>}
		</div>
	);
}

/** Shared section heading row inside `ws-card` containers (`BrowserModeSidebar`, `DesktopModeSidebar`). */
export function ModeSidebarSectionCard({
	title,
	sectionAttr,
	count,
	right,
	children,
}: {
	title: string;
	sectionAttr: string;
	count?: number;
	right?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section aria-label={title} {...{ [sectionAttr]: "" }} className="overflow-hidden ws-card">
			<div className="flex h-7 items-center justify-between gap-2 px-2">
				<h3 className="text-meta font-medium text-subtle">{title}</h3>
				{right ?? (typeof count === "number" && count > 0 ? <span className="text-meta font-normal text-subtle tnum">{count}</span> : null)}
			</div>
			{children}
		</section>
	);
}

/** Shared hover-revealed remove icon button for pinned items & desktop snapshots. */
export function SidebarRowRemoveButton({
	ariaLabel,
	tipLabel,
	dataAttrName,
	dataAttrValue,
	onRemove,
}: {
	ariaLabel: string;
	tipLabel: string;
	dataAttrName: string;
	dataAttrValue: string;
	onRemove: () => void;
}) {
	return (
		<IconButton
			type="button"
			{...{ [dataAttrName]: dataAttrValue }}
			onClick={(event) => {
				event.stopPropagation();
				onRemove();
			}}
			{...tip(tipLabel)}
			className="absolute top-1/2 right-1.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-xs opacity-0 transition-opacity duration-[120ms] group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
			label={ariaLabel}
		>
			<X {...uiIcon(14)} className="shrink-0" />
		</IconButton>
	);
}
