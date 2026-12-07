/**
 * Workspace v2 Inset-Sheet Top Strip (`docs/specs/DESIGN_SYSTEM.md`, `docs/specs/DESIGN.workspace.v2.md` §2.3).
 *
 * Unified 44 px restrained Graphite top strip with clean vertical rhythm, borderless inline thread status,
 * harmonized `6 px` ghost controls, hairline `border-b border-line` separation, and a quiet Inspector activity dot.
 */

import type { ReactNode } from "react";
import { cx } from "../../components/ui";
import { actionShortcut } from "../keys";
import type { MajorMode, ShellDomain } from "../workspace/majorMode";
import { ModeArcSwitcher, type ModeActivityMap } from "./ModeArcSwitcher";
import { tip } from "./Tooltips";

/** Compact 28 px ghost toolbar button: neutral tonal hover/active fill, crisp 6 px radius. */
export const BAR_BUTTON =
	"relative inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-[6px] px-1.5 text-[12px] ws-ghost disabled:opacity-45 disabled:hover:bg-transparent";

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

function HighlightsGlyph({ open = false }: { open?: boolean }) {
	return (
		<StripSvg size={15}>
			<rect x="3" y="4" width="18" height="16" rx="2.5" />
			<path d="M15 4v16" />
			{open && <rect x="16" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none" opacity="0.22" />}
		</StripSvg>
	);
}

/** Crisp 1.5 px stroke right-docked Companion Agent toggle glyph (`[◨]`). */
export function CompanionGlyph({ open }: { open: boolean }) {
	return (
		<StripSvg size={15}>
			<rect x="3" y="4" width="18" height="16" rx="2.5" />
			<path d="M15 4v16" />
			{open && <rect x="16" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none" opacity="0.22" />}
		</StripSvg>
	);
}

/** Crisp 1.5 px stroke bottom terminal drawer toggle glyph (`[>_]`). */
export function TerminalDrawerGlyph() {
	return (
		<StripSvg size={14}>
			<path d="m5 8 4 4-4 4" />
			<path d="M11.5 16h7.5" />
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
	/** Active Major Mode when `domain === "agents"`. */
	majorMode: MajorMode;
	onSelectMajorMode?: (mode: MajorMode) => void;
	/** Live activity dots surfaced on `ModeArcSwitcher` resting pill & arc cards. */
	modeActivity?: ModeActivityMap;
	/** Controlled open state for `ModeArcSwitcher` (e.g. toggled via `mode.switcher` shortcut). */
	modeSwitcherOpen?: boolean;
	onModeSwitcherOpenChange?: (open: boolean) => void;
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
	/** Optional fused mode-specific left/center region (e.g. code file tabs, browser URL bar, desktop display label). */
	studioLeft?: ReactNode;
	/** Optional fused mode-specific right actions placed before `ModeArcSwitcher` (e.g. lease/pin/clipboard/snapshot). */
	studioActions?: ReactNode;
	/** Compact 28 px Quick Open search trigger (`data-quick-open-bar=""`). */
	onQuickOpen?: () => void;
	/** Override visibility of the Quick Open button (defaults to Agent/Code/Writing in Workspaces). */
	showQuickOpen?: boolean;
	/** Optional bottom terminal drawer toggle shown in `code` Major Mode (`data-toggle-code-terminal=""`). */
	codeTerminal?: {
		open: boolean;
		onToggle: () => void;
	};
	/** Optional Docked Right Companion Agent toggle shown in human-driven Major Modes (`data-toggle-companion=""`). */
	companion?: {
		open: boolean;
		onToggle: () => void;
	};
	/** Optional right-docked Session Inspector toggle shown in `agent` Major Mode (`data-toggle-highlights=""`). */
	highlights?: {
		open: boolean;
		onToggle: () => void;
		/** Quiet indicator dot surfaced when active subagents, tasks, or processes exist while closed. */
		hasActivity?: boolean;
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
	modeActivity,
	modeSwitcherOpen,
	onModeSwitcherOpenChange,
	sidebarOpen,
	onToggleSidebar,
	sidebarBadge,
	darwinDesktop = false,
	title,
	statusBadge,
	place,
	studioLeft,
	studioActions,
	onQuickOpen,
	showQuickOpen,
	codeTerminal,
	companion,
	highlights,
	overflowMenu,
	meta,
}: WorkspaceTopStripProps) {
	const borderless = (domain === "agents" && majorMode === "agent") || domain === "conversations";
	const inShellTitlebar = darwinDesktop && !sidebarOpen;
	const quickKeys = actionShortcut("quickOpen");
	const highlightsKeys = actionShortcut("highlights.toggle");
	const companionKeys = actionShortcut("companion.toggle");
	const renderQuickOpen =
		showQuickOpen ?? (domain === "agents" && (majorMode === "agent" || majorMode === "code" || majorMode === "writing"));

	return (
		<header
			className={cx(
				"flex h-11 shrink-0 items-center gap-1.5 pr-3",
				inShellTitlebar
					? "border-b border-transparent bg-transparent pl-7"
					: "border-b border-line bg-[var(--ws-inset,var(--color-page))] pl-3",
			)}
			data-workspace-bar=""
			data-borderless={borderless ? "true" : "false"}
			data-shell-titlebar={inShellTitlebar ? "true" : undefined}
			data-domain={domain}
			data-major-mode-strip={domain === "agents" ? majorMode : undefined}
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

				{studioLeft ?? (
					<>
						{(title || statusBadge) && (
							<div className="flex min-w-0 items-center gap-2">
								{title && (
									<span
										className="min-w-0 truncate font-sans text-[14px] font-semibold tracking-[-0.014em] text-ink"
										data-workspace-title=""
									>
										{title}
									</span>
								)}
								{statusBadge && (
									<span className="inline-flex h-7 shrink-0 items-center px-0.5 text-muted [&_[data-pane-badge]]:gap-1.5 [&_[data-pane-badge]]:font-sans [&_[data-pane-badge]]:text-[12px] [&_[data-pane-badge]]:font-medium [&_[data-pane-badge]]:leading-none">
										{statusBadge}
									</span>
								)}
							</div>
						)}

						{place && (title || statusBadge) && <span className="mx-0.5 h-3.5 w-px shrink-0 bg-line" aria-hidden="true" />}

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
								{place.detail && <span className="shrink-0 text-[12px] text-subtle max-md:hidden">{place.detail}</span>}
								{place.onOpen && <ChevronDownGlyph />}
							</button>
						)}

						{meta}
					</>
				)}
			</div>

			<div className="flex shrink-0 items-center gap-1">
				{studioActions}

				{renderQuickOpen && (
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

				{domain === "agents" && codeTerminal && (
					<button
						type="button"
						className={BAR_BUTTON}
						aria-pressed={codeTerminal.open}
						aria-label={codeTerminal.open ? "Hide terminal drawer" : "Show terminal drawer"}
						data-active={codeTerminal.open ? "true" : undefined}
						data-toggle-code-terminal=""
						onClick={codeTerminal.onToggle}
						{...tip(codeTerminal.open ? "Hide terminal drawer" : "Show terminal drawer")}
					>
						<TerminalDrawerGlyph />
					</button>
				)}

				{domain === "agents" && onSelectMajorMode && (
					<ModeArcSwitcher
						mode={majorMode}
						onSelectMode={onSelectMajorMode}
						className="rounded-[6px] px-2"
						{...(modeActivity ? { activity: modeActivity } : {})}
						{...(modeSwitcherOpen !== undefined ? { open: modeSwitcherOpen } : {})}
						{...(onModeSwitcherOpenChange ? { onOpenChange: onModeSwitcherOpenChange } : {})}
					/>
				)}

				{domain === "agents" && majorMode !== "agent" && companion && (
					<button
						type="button"
						className={BAR_BUTTON}
						aria-pressed={companion.open}
						aria-label={companion.open ? "Hide companion agent" : "Show companion agent"}
						data-active={companion.open ? "true" : undefined}
						data-toggle-companion=""
						onClick={companion.onToggle}
						{...tip(
							companionKeys
								? `${companion.open ? "Hide" : "Show"} companion agent (${companionKeys})`
								: `${companion.open ? "Hide" : "Show"} companion agent`,
						)}
					>
						<CompanionGlyph open={companion.open} />
					</button>
				)}

				{domain === "agents" && majorMode === "agent" && highlights && (
					<button
						type="button"
						className={BAR_BUTTON}
						aria-pressed={highlights.open}
						aria-label={highlights.open ? "Hide session inspector" : "Show session inspector"}
						data-active={highlights.open ? "true" : undefined}
						data-toggle-highlights=""
						onClick={highlights.onToggle}
						{...tip(
							highlightsKeys ? `Session inspector (${highlightsKeys})` : "Session inspector",
						)}
					>
						<HighlightsGlyph open={highlights.open} />
						{highlights.hasActivity && !highlights.open && (
							<span
								className="pointer-events-none absolute top-1.5 right-1.5 size-[5.5px] rounded-full bg-blue-glyph ring-2 ring-[var(--ws-inset,var(--color-page))]"
								data-highlights-activity-dot=""
								aria-hidden="true"
							/>
						)}
					</button>
				)}

				{overflowMenu}
			</div>
		</header>
	);
}
