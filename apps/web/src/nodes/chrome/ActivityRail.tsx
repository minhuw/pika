/**
 * Far-left 56 px Activity Rail for Pika Workbench (`RFC-008` §4.5, `docs/specs/DESIGN.workspace.v2.md` §2.1).
 *
 * Holds the four top-level work & archive domains at the top (`agents`, `conversations`, `chatrooms`,
 * `pika` Archive) with crisp 20 px Kubai icons and a 3 px active indicator pill, plus the calm two-icon
 * operational cluster at the bottom (`fleet` live status & overview, and `Settings`).
 */

import {
	KubaiAgentsIcon,
	KubaiArchiveIcon,
	KubaiBotsIcon,
	KubaiChatroomsIcon,
	KubaiConversationsIcon,
	KubaiFleetIcon,
	KubaiSettingsIcon,
} from "../../components/KubaiIcons";
import { cx } from "../../components/ui";
import { actionShortcut } from "../keys";
import type { ShellDomain } from "../workspace/majorMode";
import { connectionLabel, resolveFleetHealthTone } from "./FleetView";
import { tip } from "./Tooltips";

export interface ActivityRailProps {
	domain: ShellDomain;
	onSelectDomain: (domain: ShellDomain) => void;
	/** Adds macOS `hiddenInset` traffic-light clearance at the top of the rail. */
	darwinDesktop?: boolean;
	/** Whether to show the Conversations domain button (defaults to `true`). */
	showConversations?: boolean;
	/** Whether to show the Chatrooms domain button (defaults to `true`). */
	showChatrooms?: boolean;
	/** Count of currently online relay sessions surfaced in the Fleet tooltip & label. */
	onlineSessions?: number;
	/** Shows a subtle 6 px activity dot on the Chatrooms icon when true. */
	unreadChatrooms?: boolean;
	/** Total open Bot `Needs you` count across all bots (lights a subtle 6 px yellow dot when > 0). */
	botNeeds?: number;
	/** Live WebSocket connection status for the Fleet indicator dot and summary. */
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
	onSettings?: () => void;
	/** Highlights the bottom-left Settings gear button while Client Settings is open. */
	settingsOpen?: boolean;
	className?: string;
}

const RAIL_DOMAIN_BUTTON =
	"group/rail relative flex size-9 items-center justify-center rounded-[7px] text-muted transition-[background-color,color,scale] duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink active:scale-[var(--scale-press)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent motion-reduce:transition-none";

const RAIL_DOMAIN_ACTIVE = "text-page hover:bg-transparent hover:text-page";

function ActiveRailPill() {
	return (
		<span
			className="pointer-events-none absolute inset-0 rounded-[7px] bg-ink"
			data-rail-active-pill=""
			aria-hidden="true"
		/>
	);
}

export function ActivityRail({
	domain,
	onSelectDomain,
	darwinDesktop = false,
	showConversations = true,
	showChatrooms = true,
	onlineSessions = 0,
	unreadChatrooms = false,
	botNeeds = 0,
	socket,
	online,
	nodes,
	needs = 0,
	failed = 0,
	working = 0,
	onSettings,
	settingsOpen = false,
	className,
}: ActivityRailProps) {
	const connected = socket === "open";
	const healthTone = resolveFleetHealthTone(socket, needs, failed);
	const statusText = connectionLabel(socket);
	const allNodesOffline = connected && nodes > 0 && online === 0;
	const settingsShortcut = actionShortcut("settings");

	const nodesText =
		nodes === 0
			? "0 nodes online"
			: online === nodes
				? `${nodes} ${nodes === 1 ? "node" : "nodes"} online`
				: `${online} of ${nodes} nodes online`;

	const fleetSummary = [
		statusText,
		connected && nodes > 0 ? nodesText : undefined,
		onlineSessions > 0 ? `${onlineSessions} active` : working > 0 ? `${working} working` : undefined,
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
				"flex w-[56px] shrink-0 flex-col bg-[var(--ws-rail,var(--color-sidebar))] select-none",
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
						<span className="relative z-10 flex items-center justify-center"><KubaiAgentsIcon active={domain === "agents"} /></span>
					</button>

					{showConversations && (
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
							<span className="relative z-10 flex items-center justify-center"><KubaiConversationsIcon active={domain === "conversations"} /></span>
						</button>
					)}

					<button
						type="button"
						aria-label={botNeeds > 0 ? `Bots (${botNeeds === 1 ? "1 needs you" : `${botNeeds} need you`})` : "Bots"}
						aria-pressed={domain === "bots"}
						data-rail-domain="bots"
						data-active={domain === "bots" ? "true" : undefined}
						onClick={() => onSelectDomain("bots")}
						{...tip(botNeeds > 0 ? `Bots · ${botNeeds === 1 ? "1 needs you" : `${botNeeds} need you`}` : "Bots")}
						className={cx(RAIL_DOMAIN_BUTTON, domain === "bots" && RAIL_DOMAIN_ACTIVE)}
					>
						{domain === "bots" && <ActiveRailPill />}
						<span className="relative z-10 flex items-center justify-center"><KubaiBotsIcon active={domain === "bots"} /></span>
						{botNeeds > 0 && (
							<span
								className="pointer-events-none absolute top-1.5 right-1.5 z-20 size-[6px] rounded-full bg-yellow-glyph ring-2 ring-[var(--ws-rail,var(--color-sidebar))]"
								data-rail-dot="bots"
								aria-hidden="true"
							/>
						)}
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
							<span className="relative z-10 flex items-center justify-center"><KubaiChatroomsIcon active={domain === "chatrooms"} /></span>
							{unreadChatrooms && (
								<span
									className="pointer-events-none absolute top-1.5 right-1.5 z-20 size-[6px] rounded-full bg-signal ring-2 ring-[var(--ws-rail,var(--color-sidebar))]"
									data-rail-dot="chatrooms"
									aria-hidden="true"
								/>
							)}
						</button>
					)}

					<button
						type="button"
						aria-label="Pika Archive"
						aria-pressed={domain === "pika"}
						data-rail-domain="pika"
						data-active={domain === "pika" ? "true" : undefined}
						onClick={() => onSelectDomain("pika")}
						{...tip("Pika Archive")}
						className={cx(RAIL_DOMAIN_BUTTON, domain === "pika" && RAIL_DOMAIN_ACTIVE)}
					>
						{domain === "pika" && <ActiveRailPill />}
						<span className="relative z-10 flex items-center justify-center"><KubaiArchiveIcon active={domain === "pika"} /></span>
					</button>
				</nav>

				<div className="flex flex-col items-center gap-1.5">
					<button
						type="button"
						aria-label={`Active fleet: ${fleetSummary}`}
						aria-pressed={domain === "fleet"}
						data-rail-domain="fleet"
						data-fleet-trigger=""
						data-socket-status={socket}
						data-health-tone={healthTone}
						data-active={domain === "fleet" ? "true" : undefined}
						onClick={() => onSelectDomain("fleet")}
						{...tip(`Active fleet · ${fleetSummary}`)}
						className={cx(RAIL_DOMAIN_BUTTON, domain === "fleet" && RAIL_DOMAIN_ACTIVE)}
					>
						{domain === "fleet" && <ActiveRailPill />}
						<span className="relative z-10 flex items-center justify-center"><KubaiFleetIcon active={domain === "fleet"} /></span>
						<span
							className={cx(
								"pointer-events-none absolute top-1.5 right-1.5 z-20 size-[6px] rounded-full ring-2 ring-[var(--ws-rail,var(--color-sidebar))] transition-colors duration-[140ms]",
								healthTone === "reconnecting"
									? "border-[1.5px] border-dashed border-subtle bg-[var(--ws-rail,var(--color-sidebar))]"
									: healthTone === "failed"
										? "bg-red-glyph"
										: healthTone === "needs"
											? "bg-yellow-glyph"
											: allNodesOffline
												? "bg-muted"
												: "bg-green-glyph",
							)}
							data-health-dot={healthTone}
							aria-hidden="true"
						/>
					</button>

					<button
						type="button"
						aria-label="Settings"
						aria-pressed={Boolean(settingsOpen)}
						data-app-menu-open=""
						data-settings-open={settingsOpen ? "true" : undefined}
						onClick={() => onSettings?.()}
						{...tip(settingsShortcut ? `Settings (${settingsShortcut})` : "Settings")}
						className={cx(RAIL_DOMAIN_BUTTON, settingsOpen && RAIL_DOMAIN_ACTIVE)}
					>
						{settingsOpen && <span className="pointer-events-none absolute inset-0 rounded-[7px] bg-ink" aria-hidden="true" />}
						<span className="relative z-10 flex items-center justify-center"><KubaiSettingsIcon size={19} active={Boolean(settingsOpen)} /></span>
					</button>
				</div>
			</div>
		</aside>
	);
}
