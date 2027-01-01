/**
 * Persistent Docked Right Companion Agent container (`docs/specs/DESIGN_SYSTEM.md`, "Docked agent"). It has the
 * ground of the page and a hairline to what it stands beside; its thread has the docked look (`DockedWorklog.tsx`).
 */

import { Check, ChevronDown, PanelRightClose, Plus } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type PointerEvent as ReactPointerEvent, useEffect, useRef } from "react";
import { Avatar } from "../../components/Avatar";
import { uiIcon } from "../../components/icons";
import { cn, IconButton } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { usePhoneBack, usePhoneViewport } from "../../lib/phone";
import { useTopBar } from "../chrome/SidebarColumn";
import { tip } from "../chrome/Tooltips";
import { sanitize } from "../contract";
import { SPLITTER_LINE, splitterKeySize } from "../Splitter";
import { type PaneMark, StatusGlyph } from "./status";

export const DEFAULT_COMPANION_WIDTH = 340;
export const MIN_COMPANION_WIDTH = 280;
export const MAX_COMPANION_WIDTH = 560;

export interface CompanionSessionOption {
	id: string;
	label: string;
	detail?: string;
	mark?: PaneMark;
}

export interface CompanionAgentPaneProps {
	sessions: readonly CompanionSessionOption[];
	activeSessionId?: string;
	onSelectSession: (sessionId: string) => void;
	onNewSession?: () => void;
	/** The button in the header that hides the pane. Without it, the bar beside the pane has the only one. */
	onCollapse?: () => void;
	/** The header is a part of the top of the window, beside the bar of the canvas, and not under it. */
	atWindowTop?: boolean;
	open?: boolean;
	width?: number;
	onWidthChange?: (width: number) => void;
	minWidth?: number;
	maxWidth?: number;
	fallbackTitle?: string;
	headerActions?: ReactNode;
	className?: string;
	children?: ReactNode;
}

export function CompanionAgentPane({
	sessions,
	activeSessionId,
	onSelectSession,
	onNewSession,
	onCollapse,
	atWindowTop = false,
	open = true,
	width = DEFAULT_COMPANION_WIDTH,
	onWidthChange,
	minWidth = MIN_COMPANION_WIDTH,
	maxWidth = MAX_COMPANION_WIDTH,
	fallbackTitle = "New agent",
	headerActions,
	className,
	children,
}: CompanionAgentPaneProps) {
	const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);
	const dragCleanupRef = useRef<(() => void) | null>(null);

	useEffect(() => () => dragCleanupRef.current?.(), []);
	const phone = usePhoneViewport();
	usePhoneBack(phone && open, () => onCollapse?.());
	const dragsWindow = "data-electron-drag" in useTopBar().attrs && atWindowTop && !phone;

	if (!open) return null;

	const activeSession = activeSessionId ? sessions.find((s) => s.id === activeSessionId) : undefined;
	const activeLabel = activeSession?.label.trim() ? sanitize(activeSession.label.trim()) : sanitize(fallbackTitle);
	const activeDetail = activeSession?.detail?.trim() ? sanitize(activeSession.detail.trim()) : undefined;
	// The machine detail only disambiguates the header when picking is possible and the detail varies across sessions;
	// with one session (or one shared detail) it is redundant there - it stays in the dropdown rows, tooltip and aria-label.
	const showHeaderDetail = Boolean(activeDetail) && sessions.length > 1 && new Set(sessions.map((sess) => sess.detail?.trim())).size > 1;
	const clampedWidth = Math.max(minWidth, Math.min(maxWidth, Math.round(width)));
	const working = activeSession?.mark === "working";
	const hasMenuItems = sessions.length > 0 || Boolean(onNewSession);

	const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (!onWidthChange || (event.button !== undefined && event.button !== 0)) return;
		event.preventDefault();
		dragCleanupRef.current?.();
		dragStateRef.current = { startX: event.clientX, startWidth: clampedWidth };

		const handleMove = (moveEvent: PointerEvent) => {
			const state = dragStateRef.current;
			if (!state) return;
			onWidthChange(Math.max(minWidth, Math.min(maxWidth, Math.round(state.startWidth + state.startX - moveEvent.clientX))));
		};
		const cleanup = () => {
			dragStateRef.current = null;
			dragCleanupRef.current = null;
			window.removeEventListener("pointermove", handleMove);
			window.removeEventListener("pointerup", cleanup);
			window.removeEventListener("pointercancel", cleanup);
		};
		dragCleanupRef.current = cleanup;
		window.addEventListener("pointermove", handleMove);
		window.addEventListener("pointerup", cleanup);
		window.addEventListener("pointercancel", cleanup);
	};

	const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		const next = splitterKeySize(event, { value: clampedWidth, min: minWidth, max: maxWidth, side: "right" });
		if (next === undefined) return;
		event.preventDefault();
		onWidthChange?.(next);
	};

	return (
		<aside
			aria-label="Companion agent"
			data-companion-agent=""
			style={phone ? undefined : { width: `${clampedWidth}px` }}
			className={cn(
				"flex min-h-0 flex-col bg-page",
				phone ? "fixed inset-0 z-50 w-full" : "relative shrink-0 border-l border-line",
				className,
			)}
		>
			<div
				data-companion-header=""
				className={cn("flex h-11 shrink-0 items-center justify-between gap-1 border-b border-line", phone ? "pr-1.5 pl-3" : "pr-2 pl-3")}
				{...(dragsWindow ? { "data-electron-drag": "" } : {})}
			>
				<DropdownMenu>
					<DropdownMenuTrigger
						type="button"
						disabled={!hasMenuItems}
						aria-label={`Switch bound session: ${activeLabel}${activeDetail ? ` (${activeDetail})` : ""}${working ? ", working" : ""}`}
						data-companion-session-picker=""
						{...tip(
							working
								? `${activeLabel}${activeDetail ? ` (${activeDetail})` : ""} is working. Switch bound session`
								: activeDetail && !showHeaderDetail
									? `${activeLabel} (${activeDetail}). Switch bound session`
									: "Switch bound session",
						)}
						className={cn(
							// As wide as its words where the rest of the header moves the window.
							atWindowTop ? "shrink" : "flex-1",
							"inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-sm px-2 text-left text-ui text-ink outline-none hover:bg-hover",
							"data-popup-open:bg-active data-popup-open:text-ink",
							"focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-blue-glyph disabled:opacity-disabled",
						)}
					>
						<Avatar kind="agent" working={working} />
						<span className="min-w-0 truncate font-medium">{activeLabel}</span>
						{showHeaderDetail && activeDetail && (
							<>
								<span className="shrink-0 text-subtle" aria-hidden="true">
									·
								</span>
								<span className="min-w-0 shrink-[100] truncate text-meta text-muted">{activeDetail}</span>
							</>
						)}
						{activeSession?.mark && !working && activeSession.mark !== "idle" && <StatusGlyph mark={activeSession.mark} size={14} />}
						{hasMenuItems && <ChevronDown {...uiIcon(14)} className="shrink-0 text-muted" />}
					</DropdownMenuTrigger>
					<DropdownMenuContent
						side="bottom"
						align="start"
						sideOffset={4}
						aria-label="Bound agent sessions"
						data-companion-session-menu=""
						className="min-w-[232px] max-w-[320px]"
					>
						{sessions.map((session) => {
							const isSelected = session.id === activeSessionId;
							const detail = session.detail?.trim() ? sanitize(session.detail.trim()) : undefined;
							return (
								<DropdownMenuItem
									key={session.id}
									onClick={() => onSelectSession(session.id)}
									data-companion-session-option={session.id}
									data-active={isSelected ? "true" : undefined}
								>
									<DropdownMenuIcon>
										{isSelected ? (
											<Check {...uiIcon()} className="shrink-0" />
										) : session.mark ? (
											<StatusGlyph mark={session.mark} size={14} />
										) : null}
									</DropdownMenuIcon>
									<span className={cn("min-w-0 truncate", isSelected && "font-medium")}>
										{sanitize(session.label.trim() || session.id)}
									</span>
									{detail && <DropdownMenuHint className="ml-auto">{detail}</DropdownMenuHint>}
								</DropdownMenuItem>
							);
						})}
						{onNewSession && (
							<>
								{sessions.length > 0 && <DropdownMenuSeparator />}
								<DropdownMenuItem onClick={onNewSession} data-companion-new-session="">
									<DropdownMenuIcon>
										<Plus {...uiIcon()} className="shrink-0" />
									</DropdownMenuIcon>
									<span>New agent</span>
								</DropdownMenuItem>
							</>
						)}
					</DropdownMenuContent>
				</DropdownMenu>

				<div className="flex shrink-0 items-center gap-0.5">
					{onNewSession && (
						<IconButton
							type="button"
							onClick={onNewSession}
							data-companion-new=""
							{...tip("New agent")}
							className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-blue-glyph"
							label="New agent"
						>
							<Plus {...uiIcon()} className="shrink-0" />
						</IconButton>
					)}
					{headerActions}
					{onCollapse && (
						<IconButton
							type="button"
							onClick={onCollapse}
							data-toggle-companion=""
							{...tip("Hide companion agent", "companion.toggle")}
							className={cn(
								"inline-flex shrink-0 items-center justify-center rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-blue-glyph",
								phone ? "size-11" : "size-7",
							)}
							label="Hide companion agent"
						>
							<PanelRightClose {...uiIcon()} className="shrink-0" />
						</IconButton>
					)}
				</div>
			</div>
			{/* After the header: a region that drags the window is freed again only by what comes later in the page. */}
			{!phone && onWidthChange && (
				<div
					role="separator"
					aria-orientation="vertical"
					aria-label="Resize companion agent"
					aria-valuenow={clampedWidth}
					aria-valuemin={minWidth}
					aria-valuemax={maxWidth}
					tabIndex={0}
					data-companion-resize=""
					onPointerDown={handleResizePointerDown}
					onKeyDown={handleResizeKeyDown}
					// Its line lies on the border of the pane.
					className={cn("absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize [-webkit-app-region:no-drag]", SPLITTER_LINE)}
				/>
			)}

			<div data-companion-agent-body="" className="flex min-h-0 flex-1 flex-col overflow-hidden">
				{children}
			</div>
		</aside>
	);
}
