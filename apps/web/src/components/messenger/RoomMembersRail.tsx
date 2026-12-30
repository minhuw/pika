import { useQuery } from "@tanstack/react-query";
import { Bot, Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { type CloudBotRecord, useApi } from "../../lib/api";
import { deviceLabel } from "../../lib/devices";
import { relayName, relayTitle, sessionLabel, shortId } from "../../lib/relay";
import type { OnlineSession, RelayRoom } from "../../lib/types";
import { uiIcon } from "../icons";
import { useSigningOut } from "../Layout";
import { cx } from "../ui";
import { Button } from "../ui-shadcn/button";
import { Input } from "../ui-shadcn/input";
import { botPresetLabel, formatError, isBotPaused, isManagedRoom, memberLocation, STATE_WORD } from "./helpers";
import { RepBadge, SessionName, StateDot } from "./primitives";
import type { PeerState } from "./types";

export function RoomMembersRail({
	room,
	onlineSessions,
	bots = [],
	memberBusyId,
	onToggleMember,
	onToggleRepresentative,
	onMentionBot,
	onClose,
}: {
	room: RelayRoom;
	onlineSessions: readonly OnlineSession[];
	bots?: readonly CloudBotRecord[];
	memberBusyId: string | null;
	onToggleMember: (roomName: string, sessionId: string, isMember: boolean) => Promise<void>;
	onToggleRepresentative: (roomName: string, sessionId: string, isRepresentative: boolean) => Promise<void>;
	onMentionBot?: (slug: string) => void;
	onClose: () => void;
}) {
	const api = useApi();
	const { signingOut } = useSigningOut();
	const [filter, setFilter] = useState("");
	const [customSessionId, setCustomSessionId] = useState("");
	const [addError, setAddError] = useState<string | null>(null);
	const [memberError, setMemberError] = useState<string | null>(null);

	const [prevRoomName, setPrevRoomName] = useState(room.name);
	if (prevRoomName !== room.name) {
		setPrevRoomName(room.name);
		setAddError(null);
		setMemberError(null);
	}

	const sortedBots = useMemo(
		() =>
			[...bots].sort((a, b) => {
				const pausedDiff = Number(isBotPaused(a)) - Number(isBotPaused(b));
				if (pausedDiff !== 0) return pausedDiff;
				return (a.slug || a.name || a.id).localeCompare(b.slug || b.name || b.id);
			}),
		[bots],
	);

	const managed = isManagedRoom(room);
	const recentSessionsQuery = useQuery({
		queryKey: ["sessions", "relay-picker"],
		queryFn: () => api.sessions({}, undefined, 30),
		enabled: !signingOut && !managed,
	});

	const onlineById = useMemo(() => new Map(onlineSessions.map((s) => [s.id, s])), [onlineSessions]);
	const memberIds = useMemo(() => new Set(room.members.map((m) => m.sessionId)), [room.members]);

	const availableToAdd = useMemo(() => {
		const list: { id: string; label: string; title?: string; named: boolean; project: string; device: string; state: PeerState }[] = [];
		const seen = new Set<string>(memberIds);
		for (const s of onlineSessions) {
			if (seen.has(s.id)) continue;
			seen.add(s.id);
			list.push({
				id: s.id,
				label: relayName(s),
				title: relayTitle(s),
				named: Boolean(s.handle || s.name || s.title),
				project: s.project || "—",
				device: deviceLabel(s),
				state: s.state,
			});
		}
		for (const rec of recentSessionsQuery.data?.items ?? []) {
			if (seen.has(rec.id)) continue;
			seen.add(rec.id);
			list.push({
				id: rec.id,
				label: sessionLabel(rec),
				named: Boolean(rec.title),
				project: rec.project || "—",
				device: deviceLabel(rec),
				state: "offline",
			});
		}
		const q = filter.trim().toLowerCase();
		if (!q) return list;
		return list.filter(
			(c) =>
				c.label.toLowerCase().includes(q)
				|| (c.title?.toLowerCase().includes(q) ?? false)
				|| c.id.toLowerCase().includes(q)
				|| c.project.toLowerCase().includes(q)
				|| c.device.toLowerCase().includes(q),
		);
	}, [onlineSessions, recentSessionsQuery.data, memberIds, filter]);

	const handleMemberToggle = async (sessionId: string, isMember: boolean) => {
		setMemberError(null);
		try {
			await onToggleMember(room.name, sessionId, isMember);
		} catch (cause) {
			setMemberError(formatError(cause));
		}
	};

	const handleRepresentativeToggle = async (sessionId: string, isRep: boolean) => {
		setMemberError(null);
		try {
			await onToggleRepresentative(room.name, sessionId, isRep);
		} catch (cause) {
			setMemberError(formatError(cause));
		}
	};

	const handleAddById = async () => {
		const sid = customSessionId.trim();
		if (!sid) return;
		setAddError(null);
		setMemberError(null);
		try {
			await onToggleMember(room.name, sid, false);
			setCustomSessionId("");
		} catch (cause) {
			setAddError(formatError(cause));
		}
	};

	return (
		<aside
			aria-label="Room members"
			data-imessage-member-drawer=""
			onKeyDown={(event) => {
				if (event.key === "Escape") onClose();
			}}
			className="flex h-full min-h-0 flex-col bg-sidebar max-xl:fixed max-xl:inset-y-11 max-xl:right-0 max-xl:z-30 max-xl:w-full max-xl:max-w-[360px] max-xl:border-l max-xl:border-line-strong max-xl:shadow-float xl:w-[340px] xl:shrink-0 xl:border-l xl:border-line"
		>
			<div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line px-4">
				<div className="flex min-w-0 items-baseline gap-2">
					<h2 className="text-ui font-semibold text-ink">Members</h2>
					<span className="tnum text-meta text-subtle">{room.members.length}</span>
				</div>
				<button
					type="button"
					onClick={onClose}
					aria-label="Close members"
					className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:size-11"
				>
					<X {...uiIcon(14)} />
				</button>
			</div>

			{memberError && (
				<div
					role="alert"
					data-imessage-member-error=""
					className="mx-3 mt-2 flex items-start justify-between gap-2 rounded-sm bg-red-soft px-3 py-2 text-meta text-red"
				>
					<span className="min-w-0 flex-1">{memberError}</span>
					<button
						type="button"
						onClick={() => setMemberError(null)}
						aria-label="Dismiss member error"
						className="shrink-0 font-medium underline hover:no-underline"
					>
						Dismiss
					</button>
				</div>
			)}

			<div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-3">
				<section aria-label="Current members">
					{room.members.length === 0 ? (
						<p className="px-1 py-2 text-meta text-subtle" data-imessage-room-members="">
							No members yet. Add a session below or run <code className="code-chip">/relay join {room.name}</code>.
						</p>
					) : (
						<ul className="space-y-0.5" data-imessage-room-members="">
							{room.members.map((m) => {
								const isRep = m.sessionId === room.representative;
								const onlineEntry = onlineById.get(m.sessionId);
								const canLink = onlineEntry ? onlineEntry.recorded : true;
								const name = <SessionName label={relayName(m)} title={relayTitle(m)} />;
								const named = Boolean(m.handle || m.name || m.title);
								const subtitle = memberLocation(m);
								return (
									<li
										key={m.sessionId}
										className="flex items-center gap-2 rounded-sm px-2 py-2 text-ui transition-colors duration-[120ms] hover:bg-hover"
									>
										<StateDot state={m.state} />
										<div className="min-w-0 flex-1">
											<div className="flex min-w-0 items-center gap-1.5">
												{canLink ? (
													<Link
														to={`/s/${encodeURIComponent(m.sessionId)}`}
														className={cx(
															"min-w-0 truncate font-medium text-ink underline decoration-line underline-offset-[3px] hover:decoration-ink",
															!named && "mono",
														)}
														title={m.sessionId}
													>
														{name}
													</Link>
												) : (
													<span className={cx("min-w-0 truncate font-medium text-ink", !named && "mono")} title={m.sessionId}>
														{name}
													</span>
												)}
												{isRep && <RepBadge />}
												<span className="sr-only">{STATE_WORD[m.state]}</span>
											</div>
											<div className="flex min-w-0 items-center gap-1.5 text-meta text-subtle">
												{subtitle && (
													<span className="truncate" title={m.cwd ?? undefined}>
														{subtitle}
													</span>
												)}
												<span className="mono shrink-0 text-meta">{shortId(m.sessionId)}</span>
											</div>
										</div>
										<div className="flex shrink-0 items-center gap-1">
											<button
												type="button"
												disabled={memberBusyId === m.sessionId}
												onClick={() => void handleRepresentativeToggle(m.sessionId, isRep)}
												data-imessage-represent-member={m.sessionId}
												className={cx(
													"h-6 rounded-sm px-2 text-meta font-medium whitespace-nowrap transition-colors duration-[120ms] disabled:cursor-default disabled:opacity-45 max-sm:h-11",
													isRep ? "bg-accent-soft text-ink" : "text-muted hover:bg-hover hover:text-ink",
												)}
											>
												{isRep ? "Clear rep" : "Make rep"}
											</button>
											{!managed && (
												<button
													type="button"
													disabled={memberBusyId === m.sessionId}
													onClick={() => void handleMemberToggle(m.sessionId, true)}
													data-imessage-toggle-member={m.sessionId}
													className="h-6 rounded-sm px-2 text-meta font-medium whitespace-nowrap text-muted transition-colors duration-[120ms] hover:bg-red-soft hover:text-red disabled:cursor-default disabled:opacity-45 max-sm:h-11"
												>
													Remove
												</button>
											)}
										</div>
									</li>
								);
							})}
						</ul>
					)}
				</section>

				{sortedBots.length > 0 && (
					<section aria-label="Cloud Bots" data-imessage-cloud-bots="" className="border-t border-line pt-3">
						<div className="mb-1 flex items-center justify-between gap-2 px-1">
							<h3 className="text-meta font-medium text-subtle">Cloud Bots</h3>
							<span className="tnum text-meta text-subtle">{sortedBots.length}</span>
						</div>
						<p className="mb-2 px-1 text-meta leading-[1.45] text-subtle">
							Mention with <code className="code-chip">@slug</code> to wake. <code className="code-chip">@all</code> never wakes
							Bots; logical room coordination is separate from physical checkouts.
						</p>
						<ul className="space-y-0.5">
							{sortedBots.map((bot) => {
								const paused = isBotPaused(bot);
								const slug = bot.slug?.trim();
								const botKey = bot.id || bot.botId || slug || bot.name;
								return (
									<li
										key={botKey}
										data-imessage-cloud-bot={slug || botKey}
										className="flex items-center gap-2 rounded-sm px-2 py-2 text-ui transition-colors duration-[120ms] hover:bg-hover"
									>
										<Bot {...uiIcon(14)} className="shrink-0 text-muted" />
										<div className="min-w-0 flex-1">
											<div className="flex min-w-0 items-center gap-1.5">
												<span className="min-w-0 truncate font-medium text-ink">
													{bot.name || (slug ? `@${slug}` : botKey)}
												</span>
												<span
													className={cx(
														"inline-flex h-4 shrink-0 items-center rounded-xs px-1.5 text-meta leading-none font-medium",
														paused ? "bg-yellow-soft text-yellow" : "bg-green-soft text-green",
													)}
													title={!bot.enabled && !bot.paused ? "Bot is disabled" : undefined}
												>
													{paused ? "Paused" : "Active"}
												</span>
											</div>
											<div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-meta text-subtle">
												{slug && <span className="mono truncate">@{slug}</span>}
												<span className="inline-flex h-4 shrink-0 items-center rounded-xs bg-soft px-1.5 text-meta leading-none text-muted">
													{botPresetLabel(bot.preset)}
												</span>
											</div>
										</div>
										{onMentionBot && slug && (
											<button
												type="button"
												onClick={() => onMentionBot(slug)}
												data-imessage-mention-bot={slug}
												aria-label={`Mention @${slug}`}
												className="h-6 shrink-0 rounded-sm px-2 text-meta font-medium whitespace-nowrap text-muted transition-colors duration-[120ms] hover:bg-raised hover:text-ink max-sm:h-11"
											>
												@{slug}
											</button>
										)}
									</li>
								);
							})}
						</ul>
					</section>
				)}

				{managed ? (
					<div className="border-t border-line pt-3 text-meta leading-[1.5] text-subtle" data-imessage-managed-room-note="">
						{room.kind === "workspace"
							? "Members join and leave automatically when coding Agents are moved into or out of this Workspace."
							: "Active coding Agents working on this Project join and leave automatically."}
					</div>
				) : (
					<>
						<section aria-label="Add member" className="border-t border-line pt-3" data-imessage-add-members="">
							<h3 className="mb-2 px-1 text-meta font-medium text-subtle">Add member</h3>
							<div className="relative flex items-center">
								<Search {...uiIcon(14)} className="pointer-events-none absolute left-2.5 text-subtle" />
								<Input
									type="search"
									value={filter}
									onChange={(e) => setFilter(e.target.value)}
									placeholder="Filter online or recorded sessions"
									aria-label="Filter sessions to add"
									className="pl-7 text-meta"
								/>
							</div>

							{recentSessionsQuery.isError && (
								<div
									role="alert"
									data-imessage-recent-sessions-error=""
									className="mt-2 flex items-center justify-between gap-2 rounded-sm bg-red-soft px-2.5 py-1.5 text-meta text-red"
								>
									<span className="min-w-0 flex-1">Couldn’t load recent sessions: {formatError(recentSessionsQuery.error)}</span>
									<button
										type="button"
										onClick={() => void recentSessionsQuery.refetch()}
										className="shrink-0 font-medium underline hover:no-underline"
									>
										Retry
									</button>
								</div>
							)}

							{availableToAdd.length === 0 ? (
								<p className="px-1 pt-3 text-meta text-subtle">
									{filter.trim() ? `No sessions matching “${filter.trim()}”.` : "No other online or recent sessions to add."}
								</p>
							) : (
								<ul className="mt-2 space-y-0.5">
									{availableToAdd.map((c) => (
										<li
											key={c.id}
											className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-meta transition-colors duration-[120ms] hover:bg-hover"
										>
											<StateDot state={c.state} />
											<div className="min-w-0 flex-1">
												<div className={cx("truncate text-ui font-medium text-ink", !c.named && "mono")}>
													<SessionName label={c.label} title={c.title} />
												</div>
												<div className="truncate text-meta text-subtle">
													{[c.project !== "—" ? c.project : "", c.device, STATE_WORD[c.state]].filter(Boolean).join(" · ")}
												</div>
											</div>
											<button
												type="button"
												disabled={memberBusyId === c.id}
												onClick={() => void handleMemberToggle(c.id, false)}
												data-imessage-toggle-member={c.id}
												className="h-6 shrink-0 rounded-sm px-2 text-meta font-medium text-muted transition-colors duration-[120ms] hover:bg-raised hover:text-ink disabled:cursor-default disabled:opacity-45 max-sm:h-11"
											>
												Add
											</button>
										</li>
									))}
								</ul>
							)}
						</section>

						<section aria-label="Add by session ID" className="border-t border-line pt-3">
							<h3 className="mb-2 px-1 text-meta font-medium text-subtle">Add by session ID</h3>
							<form
								data-imessage-add-by-id=""
								onSubmit={(event) => {
									event.preventDefault();
									void handleAddById();
								}}
							>
								<div className="flex items-center gap-1.5">
									<Input
										type="text"
										value={customSessionId}
										onChange={(e) => {
											setCustomSessionId(e.target.value);
											setAddError(null);
										}}
										placeholder="00000000-0000-4000-8000-000000000000"
										aria-label="Session ID to add"
										className="mono min-w-0 flex-1 text-meta placeholder:font-sans"
									/>
									<Button type="submit" variant="outline" disabled={!customSessionId.trim() || memberBusyId !== null}>
										Add
									</Button>
								</div>
								{addError && (
									<p role="alert" className="mt-1.5 text-meta text-red">
										{addError}
									</p>
								)}
							</form>
						</section>
					</>
				)}
			</div>
		</aside>
	);
}
