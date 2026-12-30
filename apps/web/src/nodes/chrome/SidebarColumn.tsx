/**
 * The one sidebar of the workspace. `WorkspaceFrame` owns this column: its bar, its width, the line at its right that
 * resizes it, and whether it is there at all. The places and the fleet are `ActivityRail`'s; a view passes only what
 * it lists, which `ActivityRail` puts between them through `SidebarContent`.
 */

import { PanelLeft } from "lucide-react";
import { createContext, type ReactNode, type RefObject, useContext, useLayoutEffect, useRef } from "react";
import { uiIcon } from "../../components/icons";
import { cn } from "../../components/ui";
import { useMediaQuery } from "../../lib/hooks";
import { usePhoneBack, usePhoneViewport } from "../../lib/phone";
import { LAYOUT_BOUNDS, SIDEBAR_NARROW_PX, SIDEBAR_WIDE_PX, SIDEBAR_WIDTH } from "../layout";
import { Splitter } from "../Splitter";
import { tip } from "./Tooltips";

export interface SidebarColumnState {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Null until the owner has dragged it. */
	width: number | null;
	/** `commit` is false while the pointer still drags. */
	onWidthChange: (width: number, commit: boolean) => void;
	/** What waits for the owner, in words ("2 need you"); the button that brings the sidebar back carries it. */
	waiting?: string;
}

interface SidebarFrame {
	open: boolean;
	show: () => void;
	waiting?: string;
	darwinDesktop: boolean;
	/** Whether the focus was in what the last change of `open` took away. */
	heldFocus: RefObject<boolean>;
}

const SidebarFrameContext = createContext<SidebarFrame>({ open: true, show: () => {}, darwinDesktop: false, heldFocus: { current: false } });
const SidebarContentContext = createContext<ReactNode>(null);

/** Room for the window buttons of the macOS app, at the left of whichever bar is under them. */
const WINDOW_BUTTONS = "pl-[84px]";

/** Notes, as the element goes away, whether it had the focus. */
function useHeldFocus(element: RefObject<HTMLElement | null>, held: RefObject<boolean>) {
	useLayoutEffect(() => {
		const node = element.current;
		return () => {
			held.current = Boolean(node?.contains(document.activeElement));
		};
	}, [element, held]);
}

export function SidebarFrameProvider({ column, darwinDesktop, root, children }: { column: SidebarColumnState; darwinDesktop: boolean; root: HTMLElement | null; children: ReactNode }) {
	const heldFocus = useRef(false);
	const { open, onOpenChange, waiting } = column;
	// Hiding and showing swap one button for the other, so the keyboard goes on from the one that is there now.
	useLayoutEffect(() => {
		if (!heldFocus.current) return;
		heldFocus.current = false;
		root?.querySelector<HTMLElement>("[data-toggle-rail]")?.focus();
	}, [open, root]);
	return (
		<SidebarFrameContext.Provider value={{ open, show: () => onOpenChange(true), darwinDesktop, heldFocus, ...(waiting ? { waiting } : {}) }}>
			{children}
		</SidebarFrameContext.Provider>
	);
}

/** What every bar at the top of the canvas needs: the drag region, and room for the window buttons when it is under them. */
export function useTopBar(): { className: string | undefined; attrs: Record<string, string> } {
	const { open, darwinDesktop } = useContext(SidebarFrameContext);
	if (!darwinDesktop) return { className: undefined, attrs: {} };
	return { className: open ? undefined : WINDOW_BUTTONS, attrs: { "data-electron-drag": "", ...(open ? {} : { "data-shell-titlebar": "true" }) } };
}

/** First in the bar of every view: brings the hidden sidebar back, and says when something in it waits. */
export function ShowSidebarButton() {
	return useContext(SidebarFrameContext).open ? null : <ShowButton />;
}

function ShowButton() {
	const { show, waiting, heldFocus } = useContext(SidebarFrameContext);
	const button = useRef<HTMLButtonElement>(null);
	useHeldFocus(button, heldFocus);
	return (
		<button
			ref={button}
			type="button"
			className="relative flex size-7 shrink-0 items-center justify-center rounded-sm ws-ghost max-sm:size-11"
			aria-expanded={false}
			aria-label={waiting ? `Show sidebar (${waiting})` : "Show sidebar"}
			onClick={show}
			{...tip(waiting ? `Show sidebar · ${waiting}` : "Show sidebar", "sidebar.left")}
			data-toggle-rail=""
		>
			<PanelLeft {...uiIcon()} />
			{waiting && (
				<span
					className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-yellow-glyph ring-2 ring-page"
					data-sidebar-waiting=""
					aria-hidden="true"
				/>
			)}
		</button>
	);
}

/** What the present view lists, under a line; nothing on a view without a list. It scrolls in itself. */
export function SidebarContent() {
	const content = useContext(SidebarContentContext);
	if (!content) return <div className="min-h-0 flex-1" />;
	return (
		<>
			<div className="mx-4 h-px shrink-0 bg-line" aria-hidden="true" />
			<div className="flex min-h-0 flex-1 flex-col pt-3" data-sidebar-content="">
				{content}
			</div>
		</>
	);
}

export function SidebarColumn({ column, darwinDesktop, content, children }: { column: SidebarColumnState; darwinDesktop: boolean; content: ReactNode; children: ReactNode }) {
	const { heldFocus } = useContext(SidebarFrameContext);
	const phone = usePhoneViewport();
	const narrow = useMediaQuery(`(max-width: ${SIDEBAR_NARROW_PX}px)`);
	const wide = useMediaQuery(`(min-width: ${SIDEBAR_WIDE_PX}px)`);
	const width = column.width ?? SIDEBAR_WIDTH[wide ? "wide" : narrow ? "narrow" : "middle"];
	const aside = useRef<HTMLElement>(null);
	useHeldFocus(aside, heldFocus);
	usePhoneBack(phone && column.open, () => column.onOpenChange(false));
	const hideButton = (
		<button
			type="button"
			className={cn("flex shrink-0 items-center justify-center rounded-sm ws-ghost", phone ? "size-11" : "size-7")}
			aria-expanded={true}
			aria-label="Hide sidebar"
			onClick={() => column.onOpenChange(false)}
			{...tip("Hide sidebar", "sidebar.left")}
			data-toggle-rail=""
		>
			<PanelLeft {...uiIcon()} />
		</button>
	);
	return (
		<>
			<aside
				ref={aside}
				aria-label="Sidebar"
				className={cn(
					"@container/sidebar flex min-h-0 flex-col bg-sidebar select-none",
					phone ? "fixed inset-0 z-50 w-full" : "shrink-0",
				)}
				style={phone ? undefined : { width }}
				data-activity-rail=""
			>
				<div
					className={cn(
						"flex h-11 shrink-0 items-center gap-2 border-b border-line",
						phone ? "px-1.5" : cn("pr-2", darwinDesktop ? WINDOW_BUTTONS : "pl-4"),
					)}
					{...(darwinDesktop && !phone ? { "data-electron-drag": "", "data-rail-drag": "" } : {})}
				>
					{phone && hideButton}
					<span className="flex size-[18px] shrink-0 items-center justify-center rounded-xs bg-active text-meta font-semibold text-ink" aria-hidden="true">
						P
					</span>
					<span className="min-w-0 flex-1 truncate text-ui font-semibold text-ink">Pika</span>
					{!phone && hideButton}
				</div>
				<SidebarContentContext.Provider value={content}>{children}</SidebarContentContext.Provider>
			</aside>
			{!phone && (
				<Splitter
					name="rail"
					label="Resize sidebar"
					side="left"
					value={width}
					min={LAYOUT_BOUNDS.rail[0]}
					max={LAYOUT_BOUNDS.rail[1]}
					onChange={(next) => column.onWidthChange(next, false)}
					onCommit={(next) => column.onWidthChange(next, true)}
				/>
			)}
		</>
	);
}
