import { X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { cx } from "../../components/ui";
import { SidebarGlyph } from "../chrome/Chrome";
import { tip } from "../chrome/Tooltips";
import { isSpeculativeAgentId } from "../client";
import type { PageCommands } from "../keys";

export const HOVER_ACTIONS_CLASS =
	"pointer-events-none flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100";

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
			if (!onPrefetchAgent || !enabled || isSpeculativeAgentId(agentId)) return;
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

/** Shared 40px macOS `hiddenInset` drag header with optional trailing actions and Hide Sidebar button. */
export function SidebarHeader({
	darwinDesktop = false,
	headerAttr = "data-rail-header",
	left,
	right,
	onCollapse,
}: {
	darwinDesktop?: boolean;
	headerAttr?: string;
	left: ReactNode;
	right?: ReactNode;
	onCollapse?: () => void;
}) {
	return (
		<div
			className={cx("flex h-10 shrink-0 items-center gap-1 pr-2", darwinDesktop ? "pl-7" : "pl-2.5")}
			{...{ [headerAttr]: "" }}
			{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
		>
			{left}
			{(right || onCollapse) && (
				<div className="ml-auto flex shrink-0 items-center gap-0.5">
					{right}
					{onCollapse && (
						<button
							type="button"
							className="flex size-7 shrink-0 items-center justify-center rounded-[4px] ws-ghost"
							aria-label="Hide sidebar"
							aria-pressed={true}
							onClick={onCollapse}
							{...tip("Hide sidebar", "sidebar.left")}
							data-toggle-rail=""
						>
							<SidebarGlyph open />
						</button>
					)}
				</div>
			)}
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
				<h3 className="text-[12px] font-medium text-subtle">{title}</h3>
				{right ?? (typeof count === "number" && count > 0 ? <span className="text-[11px] font-normal text-subtle tnum">{count}</span> : null)}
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
		<button
			type="button"
			aria-label={ariaLabel}
			{...{ [dataAttrName]: dataAttrValue }}
			onClick={(event) => {
				event.stopPropagation();
				onRemove();
			}}
			{...tip(tipLabel)}
			className="absolute top-1/2 right-1.5 flex size-[22px] -translate-y-1/2 items-center justify-center rounded-[4px] opacity-0 transition-opacity duration-[120ms] ws-ghost group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
		>
			<X size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0" aria-hidden="true" />
		</button>
	);
}
