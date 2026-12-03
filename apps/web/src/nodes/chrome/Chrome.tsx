/**
 * Workspace v2 Inset-Sheet Top Strip (`docs/specs/DESIGN.workspace.v2.md` §2.3).
 *
 * Replaces the legacy 40 px `WorkspaceAppBar`, 36 px `WorkspaceHeader`, and 24 px `WorkspaceStatusBar`
 * with ONE unified 40 px top strip inside `.ws-inset-sheet`. In `agent` Major Mode the strip is
 * borderless (`border-b border-transparent`), letting the conversation breathe seamlessly from the
 * top edge of the inset canvas.
 */

import type { ReactNode } from "react";
import { cx } from "../../components/ui";
import { actionShortcut } from "../keys";
import { MAJOR_MODES, type MajorMode, type ShellDomain } from "../workspace/majorMode";
import { tip } from "./Tooltips";

/** Compact 28 px ghost toolbar button: neutral tonal hover/active fill, crisp 6 px radius. */
export const BAR_BUTTON =
	"relative inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-[6px] px-1.5 ws-ghost disabled:opacity-45 disabled:hover:bg-transparent";

function StripSvg({ size = 15, children }: { size?: number; children: ReactNode }) {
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

/** Crisp 1.5 px stroke sidebar toggle glyph (`[◧]`), shared by the reveal button and sidebar collapse trigger. */
export function SidebarGlyph({ open }: { open: boolean }) {
	return (
		<StripSvg size={15}>
			<rect x="3" y="4" width="18" height="16" rx="2.5" />
			<path d="M9 4v16" />
			{open && <rect x="4" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none" opacity="0.22" />}
		</StripSvg>
	);
}

function SearchGlyph() {
	return (
		<StripSvg size={14}>
			<circle cx="11" cy="11" r="7" />
			<path d="m20 20-3.8-3.8" />
		</StripSvg>
	);
}

function HighlightsGlyph() {
	return (
		<StripSvg size={14}>
			<rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
			<path d="M14.5 4.5v15" />
			<path d="M7.5 9.5h3.5M7.5 13h2.5" />
		</StripSvg>
	);
}

function BranchGlyph() {
	return (
		<StripSvg size={13}>
			<circle cx="6" cy="6" r="2.2" />
			<circle cx="18" cy="8" r="2.2" />
			<circle cx="6" cy="18" r="2.2" />
			<path d="M6 8.2v7.6M18 10.2a6 6 0 0 1-6 6H8.2" />
		</StripSvg>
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

export interface WorkspacePlaceControl {
	label: string;
	detail?: string;
	title?: string;
	disabled?: boolean;
	open?: boolean;
	onOpen?: (button: HTMLElement) => void;
}

export interface WorkspaceTopStripProps {
	/** Active far-left Activity Rail domain. */
	domain: ShellDomain;
	/** Active Major Mode when `domain === "workspaces"`. */
	majorMode: MajorMode;
	onSelectMajorMode?: (mode: MajorMode) => void;
	/** Whether the left sidebar is open. When false, shows the `[◧]` reveal trigger. */
	sidebarOpen: boolean;
	onToggleSidebar?: () => void;
	/** Subtle attention dot shown on the reveal button when the left sidebar is closed. */
	sidebarBadge?: ReactNode;
	/** Enables macOS `hiddenInset` drag region (and left traffic-light clearance when sidebar is hidden). */
	darwinDesktop?: boolean;
	/** Quiet title on the left (active thread name, file name, or domain heading). */
	title?: string;
	/** Optional subtle status indicator placed next to the title. */
	statusBadge?: ReactNode;
	/** Optional borderless worktree/node selector button (`data-workspace-place=""`). */
	place?: WorkspacePlaceControl;
	/** Compact 28 px Quick Open search trigger (`data-quick-open-bar=""`). */
	onQuickOpen?: () => void;
	/** Optional Floating Highlights card toggle shown in `agent` Major Mode (`data-toggle-highlights=""`). */
	highlights?: {
		open: boolean;
		onToggle: () => void;
	};
	/** Single `⋯` overflow menu slot on the far right. */
	overflowMenu?: ReactNode;
	/** Optional quiet secondary metadata on the left after the place trigger. */
	meta?: ReactNode;
}

export function WorkspaceTopStrip({
	domain,
	majorMode,
	onSelectMajorMode,
	sidebarOpen,
	onToggleSidebar,
	sidebarBadge,
	darwinDesktop = false,
	title,
	statusBadge,
	place,
	onQuickOpen,
	highlights,
	overflowMenu,
	meta,
}: WorkspaceTopStripProps) {
	const borderless = domain === "workspaces" && majorMode === "agent";
	const quickKeys = actionShortcut("quickOpen");
	const highlightsKeys = actionShortcut("highlights.toggle");

	return (
		<header
			className={cx(
				"flex h-10 shrink-0 items-center gap-1.5 bg-[var(--ws-inset,var(--color-page))] pr-2.5",
				borderless ? "border-b border-transparent" : "border-b border-line",
				darwinDesktop && !sidebarOpen ? "pl-[34px]" : "pl-2.5",
			)}
			data-workspace-bar=""
			data-borderless={borderless ? "true" : "false"}
			data-domain={domain}
			{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
		>
			<div className="flex min-w-0 flex-1 items-center gap-1.5">
				{!sidebarOpen && onToggleSidebar && (
					<button
						type="button"
						className={BAR_BUTTON}
						aria-pressed={false}
						aria-label="Show sidebar"
						onClick={onToggleSidebar}
						{...tip("Show sidebar", "sidebar.left")}
						data-toggle-rail=""
					>
						<SidebarGlyph open={false} />
						{sidebarBadge}
					</button>
				)}

				{(statusBadge || title) && (
					<div className="flex min-w-0 items-center gap-2">
						{statusBadge}
						{title && (
							<span className="min-w-0 truncate text-[13px] font-medium text-ink" data-workspace-title="">
								{title}
							</span>
						)}
					</div>
				)}

				{place && (
					<button
						type="button"
						disabled={place.disabled || !place.onOpen}
						aria-haspopup={place.onOpen ? "menu" : undefined}
						aria-expanded={place.onOpen ? Boolean(place.open) : undefined}
						onClick={(event) => place.onOpen?.(event.currentTarget)}
						className={cx(
							"inline-flex h-7 max-w-[260px] min-w-0 shrink items-center gap-1.5 rounded-[6px] px-2 text-[12px] ws-ghost disabled:opacity-60",
							place.open && "bg-[var(--ws-active,var(--color-hover))] text-ink",
						)}
						{...tip(place.title ?? place.label)}
						data-workspace-place=""
					>
						<BranchGlyph />
						<span className="min-w-0 truncate">{place.label}</span>
						{place.detail && <span className="shrink-0 text-[11.5px] text-subtle max-md:hidden">{place.detail}</span>}
						{place.onOpen && <ChevronDownGlyph />}
					</button>
				)}

				{meta}
			</div>

			<div className="flex shrink-0 items-center gap-1">
				{domain === "workspaces" && onSelectMajorMode && (
					<nav className="flex items-center gap-0.5" aria-label="Major modes" data-major-mode-bar="">
						{MAJOR_MODES.map((item) => {
							const active = majorMode === item.id;
							const shortcut = actionShortcut(`mode.${item.id}` as const);
							return (
								<button
									key={item.id}
									type="button"
									aria-pressed={active}
									data-major-mode={item.id}
									data-active={active ? "true" : undefined}
									onClick={() => onSelectMajorMode(item.id)}
									{...tip(shortcut ? `${item.label} mode (${shortcut})` : `${item.label} mode`)}
									className={cx(
										"inline-flex h-7 items-center rounded-[6px] px-2 text-[12px] ws-ghost",
										active && "font-medium text-ink",
									)}
								>
									{item.shortLabel}
								</button>
							);
						})}
					</nav>
				)}

				{domain === "workspaces" && (
					<button
						type="button"
						className={BAR_BUTTON}
						disabled={!onQuickOpen}
						aria-label="Go to file"
						onClick={onQuickOpen}
						{...tip(
							onQuickOpen
								? quickKeys
									? `Go to file… (${quickKeys})`
									: "Go to file…"
								: "Open a file once a node is connected",
						)}
						data-quick-open-bar=""
					>
						<SearchGlyph />
					</button>
				)}

				{domain === "workspaces" && majorMode === "agent" && highlights && (
					<button
						type="button"
						className={BAR_BUTTON}
						aria-pressed={highlights.open}
						aria-label={highlights.open ? "Hide session highlights" : "Show session highlights"}
						data-active={highlights.open ? "true" : undefined}
						data-toggle-highlights=""
						onClick={highlights.onToggle}
						{...tip(
							highlightsKeys ? `Session highlights (${highlightsKeys})` : "Session highlights",
						)}
					>
						<HighlightsGlyph />
					</button>
				)}

				{overflowMenu}
			</div>
		</header>
	);
}
