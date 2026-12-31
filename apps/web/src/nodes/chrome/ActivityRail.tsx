/**
 * The fixed parts of the workspace's sidebar: the places at the top, the fleet and Settings at the bottom. Between
 * them `SidebarContent` shows what the present view lists; only that part scrolls.
 * Chatrooms is reached contextually (Workspaces, Inspector, Bots, Active fleet, and `⌘K` Quick Search).
 */

import { Activity, Archive, Bot, FileText, type LucideIcon, MessageSquare, Settings, Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { uiIcon } from "../../components/icons";
import { cn, Pressable, type PressableProps, StatusDot } from "../../components/ui";
import { actionShortcut } from "../keys";
import type { ShellDomain } from "../workspace/majorMode";
import { connectionLabel, resolveFleetHealthTone } from "./FleetView";
import { SidebarContent } from "./SidebarColumn";
import { tip } from "./Tooltips";

export interface ActivityRailProps {
	domain: ShellDomain;
	/** Highlight override only (e.g. Fleet while its machine page shows under the agents domain); defaults to `domain`. */
	activeDomain?: ShellDomain;
	onSelectDomain: (domain: ShellDomain) => void;
	/** Whether to list Conversations (defaults to `true`). */
	showConversations?: boolean;
	/** Cloud documents; only where the server has the document backend. */
	showDocuments?: boolean;
	/** Open `Needs you` items across all bots. */
	botNeeds?: number;
	/** Unread chats of all bots whose turn failed, and the other unread ones. */
	botFailed?: number;
	botUnread?: number;
	/** Live WebSocket connection status of the fleet. */
	socket: "loading" | "open" | "closed" | "insecure" | "failed" | string;
	/** Count of online nodes. */
	online: number;
	/** Total configured nodes. */
	nodes: number;
	/** Unified Cloud `AttentionItem` count waiting for the owner. */
	attentionCount?: number;
	onSettings?: () => void;
	/** Marks Settings while Client Settings is open. */
	settingsOpen?: boolean;
}

export const needYou = (count: number): string => (count === 1 ? "1 needs you" : `${count} need you`);

function RailRow({
	icon: Glyph,
	label,
	active,
	children,
	...props
}: { icon: LucideIcon; label: string; active: boolean; children?: ReactNode } & Omit<PressableProps, "children">) {
	return (
		<Pressable
			variant="row"
			type="button"
			aria-label={label}
			aria-pressed={active}
			className={cn(
				"flex h-7 w-full shrink-0 items-center gap-2 rounded-sm px-2 text-left text-ui text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink ws-nav-row max-sm:h-11",
				active && "bg-nav-active font-medium text-ink",
			)}
			{...props}
			data-active={active ? "true" : undefined}
		>
			<Glyph {...uiIcon()} className="shrink-0" />
			<span className="min-w-0 flex-1 truncate">{label}</span>
			{children}
		</Pressable>
	);
}

const DOT = "size-1.5 shrink-0 rounded-full";

export function ActivityRail({
	domain,
	activeDomain,
	onSelectDomain,
	showConversations = true,
	showDocuments = false,
	botNeeds = 0,
	botFailed = 0,
	botUnread = 0,
	socket,
	online,
	nodes,
	attentionCount = 0,
	onSettings,
	settingsOpen = false,
}: ActivityRailProps) {
	const connected = socket === "open";
	const healthTone = resolveFleetHealthTone(socket);
	const statusText = connectionLabel(socket);
	const settingsShortcut = actionShortcut("settings");
	const offlineCount = Math.max(0, nodes - online);

	const nodesText =
		nodes === 0
			? "0 nodes online"
			: online === nodes
				? `${nodes} ${nodes === 1 ? "node" : "nodes"} online`
				: `${online} of ${nodes} nodes online`;

	// The fleet row speaks only of machines and transport; agent attention lives on Agents and Bots.
	// Healthy is silent: only transport trouble or offline machines earn a trailing signal.
	const fleetSummary = [statusText, connected ? nodesText : undefined].filter(Boolean).join(" · ");
	const fleetAlert = connected
		? nodes === 0 || offlineCount === 0
			? undefined
			: online === 0
				? nodes === 1
					? "Offline"
					: "All offline"
				: `${offlineCount} offline`
		: undefined;

	const botCount = botNeeds + botFailed + botUnread;
	// Amber keeps its place before red; without it, red says its word.
	const botsFailed = botNeeds === 0 && botFailed > 0;
	const botSummary = [botNeeds && needYou(botNeeds), botFailed && `${botFailed} failed`, botUnread && `${botUnread} unread`]
		.filter(Boolean)
		.join(", ");
	const place = (id: ShellDomain) => ({
		active: (activeDomain ?? domain) === id,
		onClick: () => onSelectDomain(id),
		"data-rail-domain": id,
	});

	return (
		<>
			<nav className="flex shrink-0 flex-col gap-0.5 px-2 py-3" aria-label="Workbench domains">
				<RailRow
					icon={Sparkles}
					label="Agents"
					{...place("agents")}
					{...(attentionCount > 0 ? { "aria-label": `Agents (${needYou(attentionCount)})`, ...tip(needYou(attentionCount)) } : {})}
				>
					{attentionCount > 0 && (
						<span
							className="flex shrink-0 items-center gap-1.5 text-meta font-medium text-yellow tnum"
							aria-hidden="true"
							data-rail-attention-count=""
						>
							<span className={cn(DOT, "bg-yellow-glyph")} data-rail-dot="attention" />
							{attentionCount}
						</span>
					)}
				</RailRow>
				{showConversations && <RailRow icon={MessageSquare} label="Conversations" {...place("conversations")} />}
				<RailRow
					icon={Bot}
					label="Bots"
					{...place("bots")}
					aria-label={botCount ? `Bots (${botSummary})` : "Bots"}
					{...tip(botCount ? botSummary : undefined)}
				>
					{botCount > 0 && (
						<span
							className={cn(
								"flex shrink-0 items-center gap-1.5 text-meta font-medium tnum",
								botNeeds ? "text-yellow" : botsFailed ? "text-red" : "text-subtle",
							)}
							aria-hidden="true"
						>
							<span
								className={cn(DOT, botNeeds ? "bg-yellow-glyph" : botsFailed ? "bg-red-glyph" : "bg-green-glyph")}
								data-rail-dot="bots"
							/>
							{botsFailed ? `${botFailed} failed` : botCount}
						</span>
					)}
				</RailRow>
				{showDocuments && <RailRow icon={FileText} label="Documents" {...place("documents")} />}
				<RailRow icon={Archive} label="Pika Archive" {...place("pika")} />
			</nav>

			<SidebarContent />

			<div className="flex shrink-0 flex-col gap-0.5 border-t border-line p-2">
				<RailRow
					icon={Activity}
					label="Fleet"
					{...place("fleet")}
					aria-label={`Active fleet: ${fleetSummary}`}
					data-fleet-trigger=""
					data-socket-status={socket}
					data-health-tone={healthTone}
					{...tip(`Active fleet · ${fleetSummary}`)}
				>
					{!connected ? (
						<span className="flex min-w-0 items-center gap-1.5 text-meta font-normal text-subtle tnum" aria-hidden="true">
							<span className={cn(DOT, "border border-dashed border-subtle")} data-health-dot={healthTone} />
							<span className="truncate" data-fleet-state="">
								{statusText}
							</span>
						</span>
					) : fleetAlert ? (
						<span className="flex min-w-0 items-center gap-1.5 text-meta text-muted tnum" aria-hidden="true">
							<StatusDot tone="neutral" size="sm" data-health-dot="offline" />
							<span className="truncate" data-fleet-state="">
								{fleetAlert}
							</span>
						</span>
					) : null}
				</RailRow>
				<RailRow
					icon={Settings}
					label="Settings"
					active={settingsOpen}
					onClick={() => onSettings?.()}
					data-app-menu-open=""
					data-settings-open={settingsOpen ? "true" : undefined}
					{...tip(settingsShortcut ? `Settings (${settingsShortcut})` : "Settings")}
				/>
			</div>
		</>
	);
}
