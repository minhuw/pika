/**
 * The fixed parts of the workspace's sidebar: the places at the top, the fleet and Settings at the bottom. Between
 * them `SidebarContent` shows what the present view lists; only that part scrolls.
 * Chatrooms is reached contextually (Workspaces, Inspector, Bots, Active fleet, and `⌘K` Quick Search).
 */

import { Activity, Archive, Bot, FileText, type LucideIcon, MessageSquare, Settings, Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { uiIcon } from "../../components/icons";
import { cn, Pressable, type PressableProps } from "../../components/ui";
import { actionShortcut } from "../keys";
import type { ShellDomain } from "../workspace/majorMode";
import { connectionLabel, type FleetHealthTone, resolveFleetHealthTone } from "./FleetView";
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
	/** Count of currently online relay sessions, in the fleet's summary. */
	onlineSessions?: number;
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
	/** Agents waiting for user input or approval. */
	needs?: number;
	/** Unified Cloud `AttentionItem` count waiting for the owner. */
	attentionCount?: number;
	/** Failed agents or panes. */
	failed?: number;
	/** Currently working agents or panes. */
	working?: number;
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

const FLEET_DOT: Record<FleetHealthTone, string> = {
	reconnecting: "border border-dashed border-subtle",
	failed: "bg-red-glyph",
	needs: "bg-yellow-glyph",
	connected: "bg-green-glyph",
};
const FLEET_INK: Record<FleetHealthTone, string> = {
	reconnecting: "text-subtle",
	failed: "text-red",
	needs: "text-yellow",
	connected: "text-subtle",
};

export function ActivityRail({
	domain,
	activeDomain,
	onSelectDomain,
	showConversations = true,
	showDocuments = false,
	onlineSessions = 0,
	botNeeds = 0,
	botFailed = 0,
	botUnread = 0,
	socket,
	online,
	nodes,
	needs = 0,
	attentionCount = 0,
	failed = 0,
	working = 0,
	onSettings,
	settingsOpen = false,
}: ActivityRailProps) {
	const connected = socket === "open";
	const totalNeeds = needs + attentionCount;
	const healthTone = resolveFleetHealthTone(socket, totalNeeds, failed);
	const statusText = connectionLabel(socket);
	const settingsShortcut = actionShortcut("settings");

	const nodesText =
		nodes === 0
			? "0 nodes online"
			: online === nodes
				? `${nodes} ${nodes === 1 ? "node" : "nodes"} online`
				: `${online} of ${nodes} nodes online`;

	const needsWords = totalNeeds === 1 ? "needs you" : "need you";
	const fleetSummary = [
		statusText,
		connected && nodes > 0 ? nodesText : undefined,
		onlineSessions > 0 ? `${onlineSessions} active` : working > 0 ? `${working} working` : undefined,
		totalNeeds > 0 ? needsWords : undefined,
		failed > 0 ? `${failed} failed` : undefined,
	]
		.filter(Boolean)
		.join(" · ");

	// The row has room for one fact, the one that decides the colour; the count has its one home on the rail's Needs you bell.
	const fleetState =
		healthTone === "failed"
			? `${failed} failed`
			: healthTone === "needs"
				? needsWords
				: connected && nodes > 0
					? `${online === nodes ? online : `${online} of ${nodes}`} online`
					: statusText;

	const botCount = botNeeds + botFailed + botUnread;
	// Amber keeps its place before red; without it, red says its word, as in the row of the fleet.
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
					<span className={cn("flex min-w-0 items-center gap-1.5 text-meta font-normal tnum", FLEET_INK[healthTone])} aria-hidden="true">
						<span
							className={cn(DOT, connected && healthTone === "connected" && nodes > 0 && online === 0 ? "bg-muted" : FLEET_DOT[healthTone])}
							data-health-dot={healthTone}
						/>
						<span className="truncate" data-fleet-state="">
							{fleetState}
						</span>
					</span>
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
