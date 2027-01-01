import { ArrowUpRight, AtSign, Ellipsis, Plus } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Link, useNavigate } from "react-router";
import { relayName, relayTitle } from "../../lib/relay";
import type { RelayRoom, RelayRoomMember } from "../../lib/types";
import { isMenuKey, type MenuAnchor, type MenuEntry, menuAtPointer, menuBelow, useMenu } from "../../nodes/chrome/Menu";
import { DocumentRow, useRoomDocumentRows } from "../DocumentEmbed";
import { uiIcon } from "../icons";
import { cn } from "../ui";
import { Button, IconButton } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { formatError, isManagedRoom, memberLocation, mentionTokenOf, STATE_WORD } from "./helpers";
import { agentFace, botFace, type LiveAgents, type MemberFace } from "./memberFace";
import { FaceMark, RepBadge } from "./primitives";
import type { RoomBot } from "./types";

/** Documents shown before `Show all`. */
const DOCUMENTS_SHOWN = 10;

function RailGroup({ title, children, ...attrs }: { title: string; children: ReactNode } & Record<`data-${string}`, string>) {
	return (
		<section aria-label={title} className="pt-3" {...attrs}>
			<h3 className="flex h-6 items-center px-2 text-meta font-medium text-subtle">{title}</h3>
			{children}
		</section>
	);
}

interface Mention {
	run: () => void;
	attrs: Record<`data-${string}`, string>;
}

interface Opening {
	attrs: Record<`data-${string}`, string>;
	run?: () => void;
	href?: string;
}

/**
 * One 44 px row. Its two buttons take no width until the pointer or the keyboard is on the row, so the name has the
 * whole line at rest. A phone, or a tablet without hover, gets one button with everything in a menu.
 */
function MemberRow({
	name,
	mono = false,
	face,
	ring,
	badge,
	state,
	line,
	title,
	mention,
	opening,
	onMenu,
	attrs,
}: {
	name: string;
	mono?: boolean;
	face: MemberFace;
	ring: "live" | "off";
	badge?: ReactNode;
	state?: string;
	line?: string;
	title?: string;
	mention?: Mention;
	opening?: Opening;
	/** `everything` when the menu has to hold the two buttons as well. */
	onMenu: (anchor: MenuAnchor, everything: boolean) => void;
	attrs: Record<`data-${string}`, string>;
}) {
	return (
		<li
			{...attrs}
			onContextMenu={(event) => {
				event.preventDefault();
				onMenu(menuAtPointer(event).anchor, false);
			}}
			onKeyDown={(event) => {
				if (!isMenuKey(event)) return;
				event.preventDefault();
				onMenu(menuBelow(event.currentTarget).anchor, false);
			}}
			className="group flex h-11 items-center gap-2 rounded-sm px-2 transition-colors duration-(--dur-fast) hover:bg-hover has-[:focus-visible]:bg-hover"
		>
			<FaceMark face={face} dim={24} ring={ring} />
			<span className="flex min-w-0 flex-1 flex-col" title={title || undefined}>
				<span className="flex min-w-0 items-center gap-1.5">
					<span className={cn("truncate text-ui font-medium text-ink", mono && "mono")}>{name}</span>
					{badge}
					{state && <span className="sr-only">{state}</span>}
				</span>
				{line && <span className="truncate text-meta leading-4 text-subtle">{line}</span>}
			</span>
			<span className="-ml-2 flex w-0 shrink-0 items-center overflow-hidden opacity-0 group-hover:ml-0 group-hover:w-auto group-hover:overflow-visible group-hover:opacity-100 group-has-[:focus-visible]:ml-0 group-has-[:focus-visible]:w-auto group-has-[:focus-visible]:overflow-visible group-has-[:focus-visible]:opacity-100 max-sm:hidden [@media(hover:none)]:hidden">
				{mention && (
					<IconButton size="icon-xs" label={`Mention ${name}`} onClick={mention.run} {...mention.attrs}>
						<AtSign {...uiIcon(14)} />
					</IconButton>
				)}
				{opening && (
					<IconButton
						size="icon-xs"
						label={`Open ${name}`}
						{...(opening.href ? { render: <Link to={opening.href} />, nativeButton: false } : { onClick: opening.run })}
						{...opening.attrs}
					>
						<ArrowUpRight {...uiIcon(14)} />
					</IconButton>
				)}
			</span>
			<IconButton
				label={`Actions for ${name}`}
				aria-haspopup="menu"
				onClick={(event) => onMenu(menuBelow(event.currentTarget).anchor, true)}
				data-imessage-member-menu=""
				className="-mr-2 size-11 sm:hidden [@media(hover:none)]:inline-flex"
			>
				<Ellipsis {...uiIcon()} />
			</IconButton>
		</li>
	);
}

function RoomDocuments({ ids }: { ids: readonly string[] }) {
	const [all, setAll] = useState(false);
	const rows = useRoomDocumentRows(ids);
	if (rows.length === 0) return null;
	const shown = all ? rows : rows.slice(0, DOCUMENTS_SHOWN);
	return (
		<RailGroup title="Documents" data-imessage-room-documents="">
			<ul>
				{shown.map((row) => (
					<li key={row.id}>
						<DocumentRow row={row} />
					</li>
				))}
			</ul>
			{shown.length < rows.length && (
				<Pressable
					variant="row"
					onClick={() => setAll(true)}
					data-imessage-all-documents=""
					className="flex h-7 rounded-sm pr-2 pl-10 text-ui text-subtle hover:bg-hover hover:text-ink max-sm:h-11"
				>
					Show all {rows.length}
				</Pressable>
			)}
		</RailGroup>
	);
}

/**
 * Who is in the room and what it talks about. The rows under Agents, Bots and People are what the bar counts, so
 * nothing else there is a list item.
 */
export function RoomMembersRail({
	room,
	live,
	bots,
	documentIds,
	memberBusyId,
	onToggleMember,
	onToggleRepresentative,
	onMention,
	onAddAgent,
	onOpenAgent,
	onOpenBot,
	canLinkSession = () => true,
	docked = false,
}: {
	room: RelayRoom;
	live: LiveAgents;
	bots: readonly RoomBot[];
	documentIds: readonly string[];
	memberBusyId: string | null;
	onToggleMember: (roomName: string, sessionId: string, isMember: boolean) => Promise<void>;
	onToggleRepresentative: (roomName: string, sessionId: string, isRepresentative: boolean) => Promise<void>;
	onMention: (token: string) => void;
	onAddAgent?: () => void;
	onOpenAgent?: (sessionId: string) => void;
	onOpenBot?: (botId: string) => void;
	/** Whether the session was recorded and so has a page; asked only without `onOpenAgent`. */
	canLinkSession?: (sessionId: string) => boolean;
	/** Beside the stream with a width of its own; otherwise it fills its parent, the `Sheet`. */
	docked?: boolean;
}) {
	const rowMenu = useMenu();
	const navigate = useNavigate();
	const [error, setError] = useState<string | null>(null);
	const [errorRoom, setErrorRoom] = useState(room.name);
	if (errorRoom !== room.name) {
		setErrorRoom(room.name);
		setError(null);
	}
	const managed = isManagedRoom(room);

	const attempt = async (change: () => Promise<void>) => {
		setError(null);
		try {
			await change();
		} catch (cause) {
			setError(formatError(cause));
		}
	};

	const openMenu = (name: string, anchor: MenuAnchor, groups: readonly (readonly MenuEntry[])[]) => {
		const items = groups
			.filter((group) => group.length > 0)
			.flatMap((group, index): MenuEntry[] => (index > 0 ? ["separator", ...group] : [...group]));
		if (items.length > 0) rowMenu.open({ anchor, items, label: `Actions for ${name}`, attrs: { "data-imessage-row-menu": "" } });
	};

	const agentRow = (member: RelayRoomMember) => {
		const { sessionId } = member;
		const name = relayName(member);
		const isRep = sessionId === room.representative;
		const disabled = memberBusyId === sessionId;
		const mention = () => onMention(mentionTokenOf(member));
		const href = !onOpenAgent && canLinkSession(sessionId) ? `/s/${encodeURIComponent(sessionId)}` : undefined;
		const open = onOpenAgent ? () => onOpenAgent(sessionId) : href ? () => void navigate(href) : undefined;
		return (
			<MemberRow
				key={sessionId}
				name={name}
				mono={!(member.handle || member.name || member.title)}
				face={agentFace(member, live)}
				ring="live"
				badge={isRep && <RepBadge />}
				state={STATE_WORD[member.state]}
				line={relayTitle(member)}
				title={memberLocation(member)}
				mention={{ run: mention, attrs: { "data-imessage-mention-member": sessionId } }}
				{...(open ? { opening: { run: open, href, attrs: { "data-imessage-open-member": sessionId } } } : {})}
				onMenu={(anchor, everything) =>
					openMenu(name, anchor, [
						everything
							? [{ id: "mention", label: "Mention", run: mention }, ...(open ? [{ id: "open", label: "Open", run: open }] : [])]
							: [],
						[
							{
								id: "represent",
								label: isRep ? "Clear rep" : "Make rep",
								disabled,
								run: () => void attempt(() => onToggleRepresentative(room.name, sessionId, isRep)),
							},
							...(managed
								? []
								: [
										{
											id: "remove",
											label: "Remove",
											danger: true,
											disabled,
											run: () => void attempt(() => onToggleMember(room.name, sessionId, true)),
										},
									]),
						],
					])
				}
				attrs={{ "data-imessage-member": sessionId }}
			/>
		);
	};

	const botRow = (bot: RoomBot) => {
		const slug = bot.slug;
		const mention = slug ? () => onMention(slug) : undefined;
		const open = onOpenBot ? () => onOpenBot(bot.botId) : undefined;
		return (
			<MemberRow
				key={bot.botId}
				name={bot.name}
				face={botFace(bot)}
				ring="off"
				line={[slug ? `@${slug}` : "", bot.paused ? "Paused" : ""].filter(Boolean).join(" · ")}
				{...(mention && slug ? { mention: { run: mention, attrs: { "data-imessage-mention-bot": slug } } } : {})}
				{...(open ? { opening: { run: open, attrs: { "data-imessage-open-bot": bot.botId } } } : {})}
				onMenu={(anchor, everything) =>
					openMenu(bot.name, anchor, [
						everything
							? [
									...(mention ? [{ id: "mention", label: "Mention", run: mention }] : []),
									...(open ? [{ id: "open", label: "Open", run: open }] : []),
								]
							: [],
					])
				}
				attrs={{ "data-imessage-cloud-bot": slug || bot.botId }}
			/>
		);
	};

	return (
		<aside
			aria-label="Room members"
			data-imessage-member-drawer=""
			className={cn(
				"flex h-full min-h-0 flex-col bg-sidebar",
				docked ? "w-60 shrink-0 border-l border-line min-[1600px]:w-[280px]" : "w-full",
			)}
		>
			{error && (
				<div
					role="alert"
					data-imessage-member-error=""
					className="mx-2 mt-2 flex shrink-0 items-start justify-between gap-2 rounded-sm bg-red-soft px-2 py-1.5 text-meta text-red"
				>
					<span className="min-w-0 flex-1">{error}</span>
					<Button
						type="button"
						variant="ghost"
						size="xs"
						onClick={() => setError(null)}
						aria-label="Dismiss member error"
						className="max-sm:h-11"
					>
						Dismiss
					</Button>
				</div>
			)}

			<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
				<RailGroup title="Agents">
					<ul data-imessage-room-members="">{room.members.map(agentRow)}</ul>
					{!managed && onAddAgent && (
						<Pressable
							variant="row"
							onClick={onAddAgent}
							data-imessage-add-agent=""
							className="flex h-7 gap-2 rounded-sm px-2 text-ui text-subtle hover:bg-hover hover:text-ink max-sm:h-11"
						>
							<span className="flex size-6 shrink-0 items-center justify-center">
								<Plus {...uiIcon(14)} />
							</span>
							Add agent
						</Pressable>
					)}
				</RailGroup>

				{bots.length > 0 && (
					<RailGroup title="Bots" data-imessage-cloud-bots="">
						<ul>{bots.map(botRow)}</ul>
					</RailGroup>
				)}

				<RailGroup title="People" data-imessage-people="">
					<ul>
						<li className="flex h-7 items-center gap-2 px-2">
							<FaceMark face={null} dim={24} ring="off" />
							<span className="text-ui font-medium text-ink">You</span>
						</li>
					</ul>
				</RailGroup>

				<RoomDocuments key={room.name} ids={documentIds} />
			</div>
			{rowMenu.menu}
		</aside>
	);
}
