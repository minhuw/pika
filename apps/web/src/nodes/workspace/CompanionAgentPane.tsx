/** Persistent Docked Right Companion Agent container (`docs/specs/DESIGN.workspace.v2.md` §3.2). */

import { Check, ChevronDown, PanelRightClose, Plus, Sparkle } from "lucide-react";
import { type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useRef } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { cx } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import { tip } from "../chrome/Tooltips";
import { sanitize } from "../contract";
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
	onCollapse: () => void;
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

const PANE_ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

export function CompanionAgentPane({
	sessions,
	activeSessionId,
	onSelectSession,
	onNewSession,
	onCollapse,
	open = true,
	width = DEFAULT_COMPANION_WIDTH,
	onWidthChange,
	minWidth = MIN_COMPANION_WIDTH,
	maxWidth = MAX_COMPANION_WIDTH,
	fallbackTitle = "New thread",
	headerActions,
	className,
	children,
}: CompanionAgentPaneProps) {
	const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);
	const dragCleanupRef = useRef<(() => void) | null>(null);

	useEffect(() => () => dragCleanupRef.current?.(), []);

	if (!open) return null;

	const activeSession = activeSessionId ? sessions.find((s) => s.id === activeSessionId) : undefined;
	const activeLabel = activeSession?.label.trim() ? sanitize(activeSession.label.trim()) : sanitize(fallbackTitle);
	const clampedWidth = Math.max(minWidth, Math.min(maxWidth, Math.round(width)));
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

	return (
		<aside
			aria-label="Companion agent"
			data-companion-agent=""
			style={{ width: `${clampedWidth}px` }}
			className={cx("relative flex min-h-0 shrink-0 flex-col border-l border-line bg-page", className)}
		>
			{onWidthChange && (
				<div
					role="separator"
					aria-orientation="vertical"
					aria-label="Resize companion agent"
					data-companion-resize=""
					onPointerDown={handleResizePointerDown}
					className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-accent/20"
				/>
			)}

			<div data-companion-header="" className="flex h-9 shrink-0 items-center justify-between gap-1.5 border-b border-line px-2">
				<DropdownMenu>
					<DropdownMenuTrigger
						type="button"
						disabled={!hasMenuItems}
						aria-label={`Switch bound session: ${activeLabel}`}
						data-companion-session-picker=""
						{...tip("Switch bound session")}
						className={cx(
							"inline-flex h-7 min-w-0 max-w-full flex-1 items-center gap-1.5 rounded-[6px] px-1.5 text-left text-[12px] font-medium text-ink outline-none ws-ghost",
							"data-popup-open:bg-[var(--ws-active,var(--color-hover))] data-popup-open:text-ink",
							"focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-60",
						)}
					>
						{activeSession?.mark ? <StatusGlyph mark={activeSession.mark} size={12} /> : <Sparkle size={13} {...PANE_ICON} className="shrink-0" />}
						<span className="min-w-0 flex-1 truncate">{activeLabel}</span>
						{hasMenuItems && <ChevronDown size={11} {...PANE_ICON} className="shrink-0 opacity-65" />}
					</DropdownMenuTrigger>
					<DropdownMenuContent side="bottom" align="start" sideOffset={4} aria-label="Bound agent sessions" data-companion-session-menu="" className="min-w-[232px] max-w-[320px]">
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
										{isSelected ? <Check size={13} {...PANE_ICON} className="shrink-0" /> : session.mark ? <StatusGlyph mark={session.mark} size={11} /> : null}
									</DropdownMenuIcon>
									<span className={cx("min-w-0 truncate", isSelected && "font-medium")}>{sanitize(session.label.trim() || session.id)}</span>
									{detail && <DropdownMenuHint className="ml-auto">{detail}</DropdownMenuHint>}
								</DropdownMenuItem>
							);
						})}
						{onNewSession && (
							<>
								{sessions.length > 0 && <DropdownMenuSeparator />}
								<DropdownMenuItem onClick={onNewSession} data-companion-new-session="">
									<DropdownMenuIcon>
										<Plus size={13} {...PANE_ICON} className="shrink-0" />
									</DropdownMenuIcon>
									<span>New thread</span>
								</DropdownMenuItem>
							</>
						)}
					</DropdownMenuContent>
				</DropdownMenu>

				<div className="flex shrink-0 items-center gap-0.5">
					{headerActions}
					<button
						type="button"
						onClick={onCollapse}
						aria-label="Hide companion agent"
						data-toggle-companion=""
						{...tip("Hide companion agent", "companion.toggle")}
						className="inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] outline-none ws-ghost focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
					>
						<PanelRightClose size={14} {...PANE_ICON} className="shrink-0" />
					</button>
				</div>
			</div>

			<div data-companion-agent-body="" className="flex min-h-0 flex-1 flex-col overflow-hidden">
				{children}
			</div>
		</aside>
	);
}
