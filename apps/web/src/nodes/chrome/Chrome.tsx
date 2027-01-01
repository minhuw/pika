/**
 * Workspace v2 Inset-Sheet Top Strip (`docs/specs/DESIGN_SYSTEM.md`, "Bar").
 *
 * Unified 44 px restrained Graphite top strip with clean vertical rhythm, borderless inline thread status,
 * harmonized `6 px` ghost controls, hairline `border-b border-line` separation, and a quiet Inspector activity dot.
 */

import { ChevronDown, GitBranch, PanelRight, Search, Terminal } from "lucide-react";
import type { ReactNode } from "react";
import { uiIcon } from "../../components/icons";
import { Button, cn, IconButton } from "../../components/ui";
import { actionShortcut } from "../keys";
import type { MajorMode, ShellDomain } from "../workspace/majorMode";
import { type ModeActivityMap, ModeArcSwitcher, type SwitcherEntry } from "./ModeArcSwitcher";
import { ShowSidebarButton, useTopBar } from "./SidebarColumn";
import { tip } from "./Tooltips";

/**
 * Compact 28 px ghost toolbar button look for the few raw triggers that cannot render a `Button` (dropdown-menu
 * triggers in other shards): neutral tonal hover/active fill, crisp 6 px radius. Prefer `Button variant="ghost"`
 * (or `IconButton`) everywhere a real button is rendered.
 */
export const BAR_BUTTON =
	"relative inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-sm px-1.5 text-ui text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-45 disabled:hover:bg-transparent data-active:bg-active data-active:text-ink aria-pressed:bg-active aria-pressed:text-ink";

function SearchGlyph() {
	return <Search {...uiIcon(14)} className="shrink-0" />;
}

function HighlightsGlyph({ open = false }: { open?: boolean }) {
	return <PanelRight {...uiIcon(16)} className={cn("shrink-0", open && "text-ink")} />;
}

/** Crisp Lucide right-docked Companion Agent toggle glyph (`[◨]`). */
export function CompanionGlyph({ open }: { open: boolean }) {
	return <PanelRight {...uiIcon(16)} className={cn("shrink-0", open && "text-ink")} />;
}

/** Crisp Lucide bottom terminal drawer toggle glyph (`[>_]`). */
export function TerminalDrawerGlyph() {
	return <Terminal {...uiIcon(14)} className="shrink-0" />;
}

function BranchGlyph() {
	return <GitBranch {...uiIcon(14)} className="shrink-0" />;
}

function ChevronDownGlyph() {
	return <ChevronDown {...uiIcon(14)} className="shrink-0 opacity-65" />;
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
	/** The place that is shown. */
	domain: ShellDomain;
	/** Active Major Mode when `domain === "agents"`. */
	majorMode: MajorMode;
	onSelectMajorMode?: (mode: SwitcherEntry) => void;
	/** Lists `Documents` in the mode switcher. */
	documentsEnabled?: boolean;
	/** Live activity dots surfaced on `ModeArcSwitcher` resting pill & arc cards. */
	modeActivity?: ModeActivityMap;
	/** Controlled open state for `ModeArcSwitcher` (e.g. toggled via `mode.switcher` shortcut). */
	modeSwitcherOpen?: boolean;
	onModeSwitcherOpenChange?: (open: boolean) => void;
	/** Quiet title on the left (active thread name, file name, or domain heading). */
	title?: string;
	/** Optional subtle runtime status indicator placed in the right-hand cluster before action controls. */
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
		/** Quiet blue indicator dot surfaced when active orchestration items or processes exist while closed. */
		hasActivity?: boolean;
		/** Amber indicator dot surfaced when attention is needed (blocked Swarm card, worktree conflict, or failed worker/run) while closed. */
		hasAlert?: boolean;
	};
	/** Single `⋯` overflow menu slot on the far right. */
	overflowMenu?: ReactNode;
	/** Optional quiet secondary metadata on the left after the place trigger. */
	meta?: ReactNode;
	/** Whether to render the left sidebar toggle button when the sidebar is closed (defaults to `true`). */
	showSidebarButton?: boolean;
}

export function WorkspaceTopStrip({
	domain,
	majorMode,
	onSelectMajorMode,
	documentsEnabled = false,
	modeActivity,
	modeSwitcherOpen,
	onModeSwitcherOpenChange,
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
	showSidebarButton = true,
}: WorkspaceTopStripProps) {
	const borderless = (domain === "agents" && majorMode === "agent") || domain === "conversations";
	const topBar = useTopBar();
	const quickKeys = actionShortcut("quickOpen");
	const highlightsKeys = actionShortcut("highlights.toggle");
	const companionKeys = actionShortcut("companion.toggle");
	const renderQuickOpen =
		showQuickOpen ??
		((domain === "agents" && (majorMode === "agent" || majorMode === "code" || majorMode === "writing")) || domain === "conversations");

	return (
		<header
			className={cn(
				"flex h-11 shrink-0 items-center gap-1.5 border-b border-line bg-page pr-3.5 max-sm:gap-1 max-sm:px-1.5",
				topBar.className ?? "pl-4",
			)}
			data-workspace-bar=""
			data-borderless={borderless ? "true" : "false"}
			data-domain={domain}
			data-major-mode-strip={domain === "agents" ? majorMode : undefined}
			{...topBar.attrs}
		>
			<div className="flex min-w-0 flex-1 items-center gap-1.5" data-workspace-identity="">
				{showSidebarButton && <ShowSidebarButton />}

				{studioLeft ?? (
					<>
						{title && (
							<span className="min-w-0 truncate font-sans text-ui font-semibold text-ink" data-workspace-title="">
								{title}
							</span>
						)}

						{place && title && <span className="mx-0.5 h-3.5 w-px shrink-0 bg-line" aria-hidden="true" />}

						{place && (
							<Button
								type="button"
								variant="ghost"
								disabled={place.disabled || !place.onOpen}
								aria-haspopup={place.onOpen ? "menu" : undefined}
								aria-expanded={place.onOpen ? Boolean(place.open) : undefined}
								onClick={(event) => place.onOpen?.(event.currentTarget)}
								className={cn("max-w-[260px] min-w-0 shrink px-2 text-ui disabled:opacity-60", place.open && "bg-active text-ink")}
								{...tip(place.title ?? place.label)}
								data-workspace-place=""
							>
								<BranchGlyph />
								<span className="min-w-0 truncate">{place.label}</span>
								{place.detail && <span className="shrink-0 text-meta text-subtle max-md:hidden">{place.detail}</span>}
								{place.onOpen && <ChevronDownGlyph />}
							</Button>
						)}

						{meta}
					</>
				)}
			</div>

			<div className="flex shrink-0 items-center gap-1" data-workspace-right="">
				{statusBadge && (
					<span
						data-workspace-status-slot=""
						className="mr-1 inline-flex h-7 shrink-0 items-center text-muted empty:hidden [&_[data-pane-badge]]:gap-1.5 [&_[data-pane-badge]]:font-sans [&_[data-pane-badge]]:text-meta [&_[data-pane-badge]]:font-medium [&_[data-pane-badge]]:leading-none"
					>
						{statusBadge}
					</span>
				)}

				{studioActions}

				{renderQuickOpen && (
					<IconButton
						type="button"
						variant="ghost"
						label="Quick search"
						disabled={!onQuickOpen}
						onClick={onQuickOpen}
						{...tip(
							onQuickOpen
								? quickKeys
									? `Search agents, conversations, documents & files… (${quickKeys})`
									: "Search agents, conversations, documents & files…"
								: "Search unavailable until connected",
						)}
						data-quick-open-bar=""
					>
						<SearchGlyph />
					</IconButton>
				)}

				{domain === "agents" && codeTerminal && (
					<IconButton
						type="button"
						variant="ghost"
						className="data-active:bg-active data-active:text-ink aria-pressed:bg-active aria-pressed:text-ink"
						aria-pressed={codeTerminal.open}
						label={codeTerminal.open ? "Hide terminal drawer" : "Show terminal drawer"}
						data-active={codeTerminal.open ? "true" : undefined}
						data-toggle-code-terminal=""
						onClick={codeTerminal.onToggle}
						{...tip(codeTerminal.open ? "Hide terminal drawer" : "Show terminal drawer")}
					>
						<TerminalDrawerGlyph />
					</IconButton>
				)}

				{domain === "agents" && onSelectMajorMode && (
					<>
						{(renderQuickOpen || Boolean(codeTerminal) || Boolean(studioActions)) && (
							<span className="mx-0.5 h-3.5 w-px shrink-0 bg-line" aria-hidden="true" />
						)}
						<ModeArcSwitcher
							mode={majorMode}
							onSelectMode={onSelectMajorMode}
							documents={documentsEnabled}
							className="rounded-sm px-2.5"
							{...(modeActivity ? { activity: modeActivity } : {})}
							{...(modeSwitcherOpen !== undefined ? { open: modeSwitcherOpen } : {})}
							{...(onModeSwitcherOpenChange ? { onOpenChange: onModeSwitcherOpenChange } : {})}
						/>
						{(Boolean(highlights) || Boolean(companion) || Boolean(overflowMenu)) && (
							<span className="mx-0.5 h-3.5 w-px shrink-0 bg-line" aria-hidden="true" />
						)}
					</>
				)}

				{(domain === "documents" || (domain === "agents" && majorMode !== "agent")) && companion && (
					<IconButton
						type="button"
						variant="ghost"
						className="max-sm:size-11 data-active:bg-active data-active:text-ink aria-pressed:bg-active aria-pressed:text-ink"
						aria-pressed={companion.open}
						label={companion.open ? "Hide companion agent" : "Show companion agent"}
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
					</IconButton>
				)}

				{domain === "agents" && majorMode === "agent" && highlights && (
					<IconButton
						type="button"
						variant="ghost"
						className="relative data-active:bg-active data-active:text-ink aria-pressed:bg-active aria-pressed:text-ink"
						aria-pressed={highlights.open}
						label={highlights.open ? "Hide session inspector" : "Show session inspector"}
						data-active={highlights.open ? "true" : undefined}
						data-toggle-highlights=""
						onClick={highlights.onToggle}
						{...tip(highlightsKeys ? `Session inspector (${highlightsKeys})` : "Session inspector")}
					>
						<HighlightsGlyph open={highlights.open} />
						{(highlights.hasActivity || highlights.hasAlert) && !highlights.open && (
							<span
								className={cn(
									"pointer-events-none absolute top-1.5 right-1.5 size-[5.5px] rounded-full ring-2 ring-page",
									highlights.hasAlert ? "bg-yellow-glyph" : "bg-blue-glyph",
								)}
								data-highlights-activity-dot=""
								data-highlights-alert={highlights.hasAlert ? "true" : undefined}
								aria-hidden="true"
							/>
						)}
					</IconButton>
				)}

				{overflowMenu}
			</div>
		</header>
	);
}
