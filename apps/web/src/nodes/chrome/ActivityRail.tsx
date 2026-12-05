/**
 * Far-left 56 px Activity Rail for Pika Workbench (`RFC-008` §4.5, `docs/specs/DESIGN.workspace.v2.md` §2.1).
 *
 * Holds the four pure top-level domains at the top (`agents`, `conversations`, `chatrooms`, `pika` Archive) with
 * crisp 20 px icons and a 3 px active indicator pill, plus the compact utility cluster at the bottom (connection &
 * node health popover, light/dark toggle, and the application menu).
 */

import { useRef, useState, type ReactNode } from "react";
import { cx } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import type { Theme } from "../../lib/theme";
import { actionShortcut } from "../keys";
import type { Renderer } from "../renderer";
import type { ShellDomain } from "../workspace/majorMode";
import { tip } from "./Tooltips";

export interface ActivityRailNodeItem {
	id: string;
	name: string;
	detail?: string;
	online?: boolean;
}

export interface ActivityRailProps {
	domain: ShellDomain;
	onSelectDomain: (domain: ShellDomain) => void;
	/** Adds macOS `hiddenInset` traffic-light clearance at the top of the rail. */
	darwinDesktop?: boolean;
	/** Whether to show the Chatrooms domain button (defaults to `true`). */
	showChatrooms?: boolean;
	/** Count of currently online fleet sessions; shows a subtle 5 px dot on the Pika Archive icon when > 0. */
	onlineSessions?: number;
	/** Shows a subtle 5 px activity dot on the Chatrooms icon when true. */
	unreadChatrooms?: boolean;
	/** Live WebSocket connection status for the health indicator and popover. */
	socket: "loading" | "open" | "closed" | "insecure" | "failed" | string;
	/** Count of online nodes. */
	online: number;
	/** Total configured nodes. */
	nodes: number;
	/** Agents waiting for user input or approval. */
	needs?: number;
	/** Failed agents or panes. */
	failed?: number;
	/** Currently working agents or panes. */
	working?: number;
	/** Optional list of individual nodes to display inside the health popover. */
	nodeItems?: readonly ActivityRailNodeItem[];
	/** Shown inside the health popover while notifications have not been enabled. */
	onNotify?: () => void;
	/** Terminal fallback renderer notice when WebGL is unavailable or lost. */
	renderer?: Renderer;
	/** Server build version displayed inside the health popover. */
	version?: string;
	/** Optional server git revision shown in the version tooltip. */
	revision?: string;
	theme: Theme;
	onTheme: () => void;
	onSettings?: () => void;
	onModels?: () => void;
	onHelp: () => void;
	onDocs?: () => void;
	onSignOut?: () => void;
	className?: string;
}

const DOM_RENDERER: Partial<Record<Renderer, string>> = {
	"no-webgl": "WebGL is unavailable here, so terminals draw with the DOM renderer, which is slower for heavy output.",
	"webgl-failed": "WebGL failed to start, so this terminal draws with the DOM renderer, which is slower for heavy output.",
	"context-lost": "The WebGL context was lost, so this terminal draws with the DOM renderer until it shows again.",
};

const RAIL_DOMAIN_BUTTON =
	"relative flex size-10 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent";

const RAIL_DOMAIN_ACTIVE = "bg-[var(--ws-active,var(--color-hover))] text-ink";

const RAIL_UTILITY_BUTTON =
	"relative flex size-9 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent";

function RailSvg({ size = 20, strokeWidth = 1.65, children }: { size?: number; strokeWidth?: number; children: ReactNode }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={strokeWidth}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0"
			aria-hidden="true"
		>
			{children}
		</svg>
	);
}

function ActiveRailPill() {
	return (
		<span
			className="pointer-events-none absolute top-2 bottom-2 -left-[8px] w-[3px] rounded-r-full bg-ink"
			data-rail-active-pill=""
			aria-hidden="true"
		/>
	);
}

function AgentsGlyph() {
	return (
		<RailSvg size={20}>
			<path d="M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3z" />
			<path d="M19 16l.7 2.3L22 19l-2.3.7L19 22l-.7-2.3L16 19l2.3-.7L19 16z" />
		</RailSvg>
	);
}

function ConversationsGlyph() {
	return (
		<RailSvg size={20}>
			<path d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z" />
			<path d="M8.5 8.5h7M8.5 12h4.5" />
		</RailSvg>
	);
}

function ChatroomsGlyph() {
	return (
		<RailSvg size={20}>
			<path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />
		</RailSvg>
	);
}

function ArchiveGlyph() {
	return (
		<RailSvg size={20}>
			<circle cx="12" cy="12" r="9" />
			<path d="M12 7v5l3 2" />
		</RailSvg>
	);
}

function SunGlyph() {
	return (
		<RailSvg size={18}>
			<circle cx="12" cy="12" r="4" />
			<path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
		</RailSvg>
	);
}

function MoonGlyph() {
	return (
		<RailSvg size={18}>
			<path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z" />
		</RailSvg>
	);
}

function SettingsGlyph({ size = 18 }: { size?: number }) {
	return (
		<RailSvg size={size} strokeWidth={size <= 15 ? 1.5 : 1.6}>
			<circle cx="12" cy="12" r="3" />
			<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
		</RailSvg>
	);
}

function ModelsGlyph() {
	return (
		<RailSvg size={14}>
			<rect x="6" y="6" width="12" height="12" rx="2" />
			<path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
		</RailSvg>
	);
}

function KeyboardGlyph() {
	return (
		<RailSvg size={14}>
			<rect x="2.5" y="5.5" width="19" height="13" rx="2" />
			<path d="M6.5 9.5h.01M10.2 9.5h.01M13.8 9.5h.01M17.5 9.5h.01M8 14h8" />
		</RailSvg>
	);
}

function DocsGlyph() {
	return (
		<RailSvg size={14}>
			<path d="M14.5 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7.5Z" />
			<path d="M14 2.5v5h5" />
		</RailSvg>
	);
}

function SignOutGlyph() {
	return (
		<RailSvg size={14}>
			<path d="M9.5 3.5H5.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h4" />
			<path d="M10.5 12h10" />
			<path d="m16.5 8 4 4-4 4" />
		</RailSvg>
	);
}

function connectionLabel(socket: string): string {
	if (socket === "open") return "Connected";
	if (socket === "closed") return "Reconnecting…";
	if (socket === "failed" || socket === "insecure") return "Disconnected";
	return "Connecting…";
}

type HealthTone = "connected" | "reconnecting" | "needs" | "failed";

function resolveHealthTone(socket: string, needs: number, failed: number): HealthTone {
	if (socket !== "open") return "reconnecting";
	if (failed > 0) return "failed";
	if (needs > 0) return "needs";
	return "connected";
}

function HealthDot({ tone, allNodesOffline, halo = false }: { tone: HealthTone; allNodesOffline: boolean; halo?: boolean }) {
	return (
		<span
			className={cx(
				"block shrink-0 rounded-full transition-colors duration-[140ms]",
				halo ? "size-[8px]" : "size-[7px]",
				tone === "reconnecting"
					? "border-[1.5px] border-dashed border-subtle"
					: tone === "failed"
						? cx("bg-red-glyph", halo && "ring-[3px] ring-red-soft")
						: tone === "needs"
							? cx("bg-yellow-glyph", halo && "ring-[3px] ring-yellow-soft")
							: allNodesOffline
								? "bg-muted"
								: cx("bg-green-glyph", halo && "ring-[3px] ring-green-soft"),
			)}
			data-health-dot={tone}
			aria-hidden="true"
		/>
	);
}

export function ActivityRail({
	domain,
	onSelectDomain,
	darwinDesktop = false,
	showChatrooms = true,
	onlineSessions = 0,
	unreadChatrooms = false,
	socket,
	online,
	nodes,
	needs = 0,
	failed = 0,
	working = 0,
	nodeItems,
	onNotify,
	renderer,
	version,
	revision,
	theme,
	onTheme,
	onSettings,
	onModels,
	onHelp,
	onDocs,
	onSignOut,
	className,
}: ActivityRailProps) {
	const [healthOpen, setHealthOpen] = useState(false);
	const healthTriggerRef = useRef<HTMLButtonElement>(null);

	const connected = socket === "open";
	const healthTone = resolveHealthTone(socket, needs, failed);
	const statusText = connectionLabel(socket);
	const allNodesOffline = connected && nodes > 0 && online === 0;
	const rendererNote = renderer ? DOM_RENDERER[renderer] : undefined;
	const settingsShortcut = actionShortcut("settings");
	const helpShortcut = actionShortcut("help");

	const nodesText =
		nodes === 0
			? "0 nodes online"
			: online === nodes
				? `${nodes} ${nodes === 1 ? "node" : "nodes"} online`
				: `${online} of ${nodes} nodes online`;

	const healthSummary = [
		statusText,
		connected && nodes > 0 ? nodesText : undefined,
		needs > 0 ? (needs === 1 ? "1 needs you" : `${needs} need you`) : undefined,
		failed > 0 ? `${failed} failed` : undefined,
	]
		.filter(Boolean)
		.join(" · ");

	return (
		<aside
			aria-label="Activity"
			data-activity-rail=""
			className={cx(
				"flex w-[56px] shrink-0 flex-col bg-[var(--ws-shell,var(--color-sidebar))] select-none",
				!darwinDesktop && "border-r border-[var(--ws-line,var(--color-line))] pt-2.5 pb-2.5",
				className,
			)}
		>
			{darwinDesktop && <div className="h-10 w-full shrink-0" data-electron-drag="" data-rail-drag="" aria-hidden="true" />}

			<div
				className={cx(
					"flex min-h-0 w-full flex-1 flex-col items-center justify-between",
					darwinDesktop && "border-r border-[var(--ws-line,var(--color-line))] pt-1 pb-2.5",
				)}
			>
				<nav className="flex flex-col items-center gap-1.5" aria-label="Workbench domains">
					<button
						type="button"
						aria-label="Agents"
						aria-pressed={domain === "agents"}
						data-rail-domain="agents"
						data-active={domain === "agents" ? "true" : undefined}
						onClick={() => onSelectDomain("agents")}
						{...tip("Agents")}
						className={cx(RAIL_DOMAIN_BUTTON, domain === "agents" && RAIL_DOMAIN_ACTIVE)}
					>
						{domain === "agents" && <ActiveRailPill />}
						<AgentsGlyph />
					</button>

					<button
						type="button"
						aria-label="Conversations"
						aria-pressed={domain === "conversations"}
						data-rail-domain="conversations"
						data-active={domain === "conversations" ? "true" : undefined}
						onClick={() => onSelectDomain("conversations")}
						{...tip("Conversations")}
						className={cx(RAIL_DOMAIN_BUTTON, domain === "conversations" && RAIL_DOMAIN_ACTIVE)}
					>
						{domain === "conversations" && <ActiveRailPill />}
						<ConversationsGlyph />
					</button>

					{showChatrooms && (
						<button
							type="button"
							aria-label={unreadChatrooms ? "Chatrooms (unread activity)" : "Chatrooms"}
							aria-pressed={domain === "chatrooms"}
							data-rail-domain="chatrooms"
							data-active={domain === "chatrooms" ? "true" : undefined}
							onClick={() => onSelectDomain("chatrooms")}
							{...tip("Chatrooms")}
							className={cx(RAIL_DOMAIN_BUTTON, domain === "chatrooms" && RAIL_DOMAIN_ACTIVE)}
						>
							{domain === "chatrooms" && <ActiveRailPill />}
							<ChatroomsGlyph />
							{unreadChatrooms && (
								<span
									className="pointer-events-none absolute top-2 right-2 size-[6px] rounded-full bg-accent ring-2 ring-[var(--ws-shell,var(--color-sidebar))]"
									data-rail-dot="chatrooms"
									aria-hidden="true"
								/>
							)}
						</button>
					)}

					<button
						type="button"
						aria-label={onlineSessions > 0 ? `Pika Archive (${onlineSessions} online)` : "Pika Archive"}
						aria-pressed={domain === "pika"}
						data-rail-domain="pika"
						data-active={domain === "pika" ? "true" : undefined}
						onClick={() => onSelectDomain("pika")}
						{...tip(onlineSessions > 0 ? `Pika Archive · ${onlineSessions} online` : "Pika Archive")}
						className={cx(RAIL_DOMAIN_BUTTON, domain === "pika" && RAIL_DOMAIN_ACTIVE)}
					>
						{domain === "pika" && <ActiveRailPill />}
						<ArchiveGlyph />
						{onlineSessions > 0 && (
							<span
								className="pointer-events-none absolute top-2 right-2 size-[6px] rounded-full bg-green-glyph ring-2 ring-[var(--ws-shell,var(--color-sidebar))]"
								data-rail-dot="pika"
								aria-hidden="true"
							/>
						)}
					</button>
				</nav>

			<div className="flex flex-col items-center gap-1.5">
				<button
					ref={healthTriggerRef}
					type="button"
					aria-label={`Connection and node health: ${healthSummary}`}
					aria-haspopup="dialog"
					aria-expanded={healthOpen}
					data-health-trigger=""
					data-socket-status={socket}
					data-health-tone={healthTone}
					data-active={healthOpen ? "true" : undefined}
					onClick={() => setHealthOpen((prev) => !prev)}
					{...tip(healthSummary)}
					className={cx(RAIL_UTILITY_BUTTON, healthOpen && RAIL_DOMAIN_ACTIVE)}
				>
					<HealthDot tone={healthTone} allNodesOffline={allNodesOffline} halo />
				</button>

				{healthOpen && (
					<Popover
						open
						modal={false}
						onOpenChange={(next, details) => {
							if (next) return;
							if (details.reason === "outside-press" && healthTriggerRef.current?.contains(details.event.target as Node)) return;
							setHealthOpen(false);
						}}
					>
						<PopoverContent
							anchor={healthTriggerRef.current}
							side="right"
							align="end"
							sideOffset={8}
							initialFocus={false}
							finalFocus={false}
							aria-label="Connection and node health"
							data-health-popover=""
							className="w-[240px] rounded-[6px] border border-menu-line bg-float p-3.5 text-[12px] text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))]"
						>
							<div className="flex items-center justify-between gap-2">
								<span className="inline-flex items-center gap-2 font-medium text-ink" role="status">
									<HealthDot tone={healthTone} allNodesOffline={allNodesOffline} />
									{statusText}
								</span>
								{version && (
									<span
										className="font-mono text-[11px] text-subtle"
										data-selectable=""
										data-server-version=""
										{...tip(revision ? `Built from commit ${revision}` : `pika ${version}`)}
									>
										pika {version}
									</span>
								)}
							</div>

							<div className="mt-2.5 space-y-1.5 border-t border-line pt-2.5 tnum">
								<div className="flex items-center justify-between gap-2">
									<span className="text-muted">Nodes</span>
									<span className="text-ink" data-status-nodes="">
										{connected ? nodesText : "Waiting for connection"}
									</span>
								</div>

								{nodeItems && nodeItems.length > 0 && (
									<ul className="space-y-1 pt-1">
										{nodeItems.map((node) => (
											<li key={node.id} className="flex items-center justify-between gap-2 text-[11.5px]">
												<span className="inline-flex min-w-0 items-center gap-1.5 text-ink">
													<span
														className={cx(
															"size-[5px] shrink-0 rounded-full",
															node.online === false ? "bg-subtle" : "bg-green-glyph",
														)}
														aria-hidden="true"
													/>
													<span className="truncate">{node.name}</span>
												</span>
												{node.detail && <span className="shrink-0 text-[11px] text-subtle">{node.detail}</span>}
											</li>
										))}
									</ul>
								)}

								{needs > 0 && (
									<div className="flex items-center justify-between gap-2">
										<span className="text-muted">Attention</span>
										<span className="font-medium text-yellow" data-status-needs="">
											{needs === 1 ? "1 needs you" : `${needs} need you`}
										</span>
									</div>
								)}

								{failed > 0 && (
									<div className="flex items-center justify-between gap-2">
										<span className="text-muted">Errors</span>
										<span className="font-medium text-red" data-status-failed="">
											{failed} failed
										</span>
									</div>
								)}

								{working > 0 && (
									<div className="flex items-center justify-between gap-2">
										<span className="text-muted">Working</span>
										<span className="text-ink" data-status-working="">
											{working} working
										</span>
									</div>
								)}
							</div>

							{(rendererNote || onNotify) && (
								<div className="mt-2.5 space-y-1.5 border-t border-line pt-2.5">
									{renderer && rendererNote && (
										<div className="space-y-0.5 text-[11.5px]" data-renderer={renderer} {...tip(rendererNote)}>
											<div className="font-medium text-ink">DOM renderer</div>
											<p className="text-[11px] leading-4 text-subtle">{rendererNote}</p>
										</div>
									)}

									{onNotify && (
										<button
											type="button"
											onClick={() => {
												onNotify();
												setHealthOpen(false);
											}}
											data-notify-enable=""
											className="flex h-7 w-full items-center justify-center rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-2.5 text-[12px] font-medium text-ink transition-colors duration-[140ms] hover:bg-[var(--ws-hover,var(--color-hover))]"
										>
											Turn on notifications
										</button>
									)}
								</div>
							)}
						</PopoverContent>
					</Popover>
				)}

				<button
					type="button"
					aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
					data-theme-toggle=""
					onClick={onTheme}
					{...tip(theme === "dark" ? "Light theme" : "Dark theme")}
					className={RAIL_UTILITY_BUTTON}
				>
					{theme === "dark" ? <SunGlyph /> : <MoonGlyph />}
				</button>

				<DropdownMenu modal={false}>
					<DropdownMenuTrigger
						type="button"
						aria-label="Settings and application menu"
						data-app-menu-open=""
						{...tip("Settings & menu")}
						className={cx(RAIL_UTILITY_BUTTON, "data-popup-open:bg-[var(--ws-pill,var(--color-raised))] data-popup-open:text-ink data-popup-open:shadow-[var(--ws-pill-shadow)]")}
					>
						<SettingsGlyph size={18} />
					</DropdownMenuTrigger>
					<DropdownMenuContent
						side="right"
						align="end"
						sideOffset={8}
						aria-label="Application menu"
						data-app-menu=""
						className="min-w-[216px]"
					>
						<DropdownMenuItem onClick={() => onSettings?.()} data-menu-item="settings">
							<DropdownMenuIcon>
								<SettingsGlyph size={14} />
							</DropdownMenuIcon>
							<span className="min-w-0 shrink truncate">Settings</span>
							{settingsShortcut && <DropdownMenuShortcut aria-hidden="true">{settingsShortcut}</DropdownMenuShortcut>}
						</DropdownMenuItem>

						{onModels && (
							<DropdownMenuItem onClick={onModels} data-menu-item="models">
								<DropdownMenuIcon>
									<ModelsGlyph />
								</DropdownMenuIcon>
								<span className="min-w-0 shrink truncate">Providers &amp; Models</span>
							</DropdownMenuItem>
						)}

						<DropdownMenuItem onClick={onHelp} data-keys-open="" data-menu-item="help">
							<DropdownMenuIcon>
								<KeyboardGlyph />
							</DropdownMenuIcon>
							<span className="min-w-0 shrink truncate">Keyboard shortcuts</span>
							{helpShortcut && <DropdownMenuShortcut>{helpShortcut}</DropdownMenuShortcut>}
						</DropdownMenuItem>

						<DropdownMenuItem onClick={() => onDocs?.()} data-menu-item="docs">
							<DropdownMenuIcon>
								<DocsGlyph />
							</DropdownMenuIcon>
							<span className="min-w-0 shrink truncate">Documentation</span>
						</DropdownMenuItem>

						{onSignOut && (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuItem onClick={() => void onSignOut()} data-sign-out="" data-menu-item="sign-out">
									<DropdownMenuIcon>
										<SignOutGlyph />
									</DropdownMenuIcon>
									<span className="min-w-0 shrink truncate">Sign out</span>
								</DropdownMenuItem>
							</>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			</div>
		</aside>
	);
}
