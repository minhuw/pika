/**
 * Persistent Docked Right Companion Agent container (`docs/specs/DESIGN.workspace.v2.md` §3.2).
 *
 * Hosts the bound `AgentThreadView` or `DraftThreadView` beside human-driven surfaces (`Code`, `Writing`,
 * `Browser`, `Desktop`) with a minimal 36 px header providing a Base UI session switcher dropdown and a
 * collapse toggle (`⌘⌃\`).
 */

import { type ReactNode, type PointerEvent as ReactPointerEvent, useEffect, useRef } from "react";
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
	/** Visibility toggle; defaults to `true`. When `false`, renders `null`. */
	open?: boolean;
	/** Fixed/controlled width in pixels; defaults to `340`. */
	width?: number;
	/** Optional drag-resize callback on the left hairline edge. */
	onWidthChange?: (width: number) => void;
	minWidth?: number;
	maxWidth?: number;
	/** Label displayed in the switcher trigger when no active session matches `sessions`. */
	fallbackTitle?: string;
	/** Optional compact header actions rendered right before the collapse button. */
	headerActions?: ReactNode;
	className?: string;
	children?: ReactNode;
}

function PaneSvg({ size = 14, children }: { size?: number; children: ReactNode }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0"
			aria-hidden="true"
		>
			{children}
		</svg>
	);
}

function AgentSparkGlyph() {
	return (
		<PaneSvg size={13}>
			<path d="M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3z" />
		</PaneSvg>
	);
}

function ChevronDownGlyph() {
	return (
		<svg
			width="11"
			height="11"
			viewBox="0 0 12 12"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.5"
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0 opacity-65"
			aria-hidden="true"
		>
			<path d="m3 4.5 3 3 3-3" />
		</svg>
	);
}

function CheckGlyph() {
	return (
		<PaneSvg size={13}>
			<path d="M20 6 9 17l-5-5" />
		</PaneSvg>
	);
}

function PlusGlyph() {
	return (
		<PaneSvg size={13}>
			<path d="M12 5v14M5 12h14" />
		</PaneSvg>
	);
}

function CollapseRightGlyph() {
	return (
		<PaneSvg size={14}>
			<rect x="3" y="4" width="18" height="16" rx="2.5" />
			<path d="M15 4v16" />
			<path d="m10 9.5 2.5 2.5-2.5 2.5" />
		</PaneSvg>
	);
}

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

	useEffect(() => {
		return () => {
			dragCleanupRef.current?.();
		};
	}, []);

	if (!open) return null;

	const activeSession = activeSessionId ? sessions.find((s) => s.id === activeSessionId) : undefined;
	const activeLabel = activeSession?.label.trim() ? sanitize(activeSession.label.trim()) : sanitize(fallbackTitle);
	const clampedWidth = Math.max(minWidth, Math.min(maxWidth, Math.round(width)));

	const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (!onWidthChange) return;
		if (event.button !== undefined && event.button !== 0) return;
		event.preventDefault();
		dragCleanupRef.current?.();
		dragStateRef.current = { startX: event.clientX, startWidth: clampedWidth };

		const handleMove = (moveEvent: PointerEvent) => {
			const state = dragStateRef.current;
			if (!state) return;
			const delta = state.startX - moveEvent.clientX;
			const next = Math.max(minWidth, Math.min(maxWidth, Math.round(state.startWidth + delta)));
			onWidthChange(next);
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

	const hasMenuItems = sessions.length > 0 || Boolean(onNewSession);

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
						{activeSession?.mark ? <StatusGlyph mark={activeSession.mark} size={12} /> : <AgentSparkGlyph />}
						<span className="min-w-0 flex-1 truncate">{activeLabel}</span>
						{hasMenuItems && <ChevronDownGlyph />}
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
							const label = sanitize(session.label.trim() || session.id);
							const detail = session.detail?.trim() ? sanitize(session.detail.trim()) : undefined;
							return (
								<DropdownMenuItem
									key={session.id}
									onClick={() => onSelectSession(session.id)}
									data-companion-session-option={session.id}
									data-active={isSelected ? "true" : undefined}
								>
									<DropdownMenuIcon>
										{isSelected ? <CheckGlyph /> : session.mark ? <StatusGlyph mark={session.mark} size={11} /> : null}
									</DropdownMenuIcon>
									<span className={cx("min-w-0 truncate", isSelected && "font-medium")}>{label}</span>
									{detail && <DropdownMenuHint className="ml-auto">{detail}</DropdownMenuHint>}
								</DropdownMenuItem>
							);
						})}
						{onNewSession && (
							<>
								{sessions.length > 0 && <DropdownMenuSeparator />}
								<DropdownMenuItem onClick={onNewSession} data-companion-new-session="">
									<DropdownMenuIcon>
										<PlusGlyph />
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
						className="inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] ws-ghost outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
					>
						<CollapseRightGlyph />
					</button>
				</div>
			</div>

			<div data-companion-agent-body="" className="flex min-h-0 flex-1 flex-col overflow-hidden">
				{children}
			</div>
		</aside>
	);
}
