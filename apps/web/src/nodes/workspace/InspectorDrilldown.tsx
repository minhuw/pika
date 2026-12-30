import { QueryClientContext } from "@tanstack/react-query";
import { ArrowLeft, ArrowUp, Check, Copy, ExternalLink, X } from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { Markdown } from "../../components/Markdown";
import { formatError, names, senderName, threadSelectionKey } from "../../components/messenger/helpers";
import { RepBadge } from "../../components/messenger/primitives";
import { useThreadDraft } from "../../components/messenger/useThreadDraft";
import { PlainInput, PlainTextarea } from "../../components/PlainField";
import { cn } from "../../components/ui";
import { ApiContext } from "../../lib/api";
import { isComposing } from "../../lib/composition";
import { useCopyFeedback } from "../../lib/clipboard";
import { formatDateTime } from "../../lib/format";
import { plainLine, RELAY_POLL_MS, RELAY_ROOMS_KEY, relayName, relayRoomKey } from "../../lib/relay";
import { sendRelayIdempotent } from "../../lib/relaySend";
import type { MemoryScopeSummary, RelayRoom, RelayRoomMessage } from "../../lib/types";
import { tip } from "../chrome/Tooltips";
import { sanitize } from "../contract";
import { shortAgo } from "./inbox";
import type { InspectorMemoryData, InspectorMemoryItem } from "./inspectorMemory";

const MINI_ROOM_LIMIT = 30;
const DEFAULT_LIMIT_LINES = 200;

export function InspectorRoomDrilldown({
	roomName,
	onBack,
	onClose,
	onOpenFullRoom,
}: {
	roomName: string;
	onBack: () => void;
	onClose: () => void;
	onOpenFullRoom?: (room: string) => void;
}) {
	const api = useContext(ApiContext);
	const queryClient = useContext(QueryClientContext);
	const cleanRoom = roomName.trim().replace(/^#/, "");

	const [room, setRoom] = useState<RelayRoom | null>(null);
	const [messages, setMessages] = useState<readonly RelayRoomMessage[]>([]);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const { text, setText, composingRef, send, fieldProps } = useThreadDraft(threadSelectionKey({ kind: "room", room: cleanRoom }), inputRef);
	const [selectedMentions, setSelectedMentions] = useState<ReadonlySet<string>>(() => new Set());
	const [sending, setSending] = useState(false);
	const [sendError, setSendError] = useState<string | null>(null);
	const feedRef = useRef<HTMLDivElement>(null);

	const fetchRoom = useCallback(
		async (silent = false) => {
			if (!api) return;
			if (!silent) setLoading(true);
			try {
				const res = await api.relayRoom(cleanRoom, MINI_ROOM_LIMIT);
				setRoom(res.room);
				setMessages(res.messages ?? []);
				setLoadError(null);
			} catch (cause) {
				setLoadError(formatError(cause));
			} finally {
				setLoading(false);
			}
		},
		[api, cleanRoom],
	);

	useEffect(() => {
		setRoom(null);
		setMessages([]);
		setLoadError(null);
		setSendError(null);
		setSelectedMentions(new Set());
		void fetchRoom(false);
		const timer = setInterval(() => void fetchRoom(true), RELAY_POLL_MS);
		return () => clearInterval(timer);
	}, [fetchRoom]);

	const messageById = useMemo(() => new Map(messages.map((m) => [m.id, m] as const)), [messages]);
	const lastMessageId = messages.at(-1)?.id ?? "";

	useEffect(() => {
		const el = feedRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [lastMessageId, messages.length]);

	const toggleMention = (target: string) => {
		setSelectedMentions((prev) => {
			const next = new Set(prev);
			if (target === "all") {
				return next.has("all") ? new Set() : new Set(["all"]);
			}
			next.delete("all");
			if (!next.delete(target)) next.add(target);
			return next;
		});
	};

	const handleSend = async () => {
		const body = text.trim();
		if (!api || !body || sending || composingRef.current) return;
		setSending(true);
		setSendError(null);
		const mentions = selectedMentions.size > 0 ? [...selectedMentions] : undefined;
		const message = send(mentions ? { mentions } : undefined);
		try {
			await sendRelayIdempotent(
				api,
				{
					room: cleanRoom,
					text: body,
					...(mentions ? { mentions } : {}),
					urgent: false,
				},
				{ ...(message ? { id: message.id, sentAt: message.sentAt } : {}) },
			);
			message?.taken();
			if (queryClient) {
				void queryClient.invalidateQueries({ queryKey: RELAY_ROOMS_KEY });
				void queryClient.invalidateQueries({ queryKey: relayRoomKey(cleanRoom) });
			}
			await fetchRoom(true);
		} catch (cause) {
			message?.failed();
			setSendError(formatError(cause));
		} finally {
			setSending(false);
		}
	};

	const now = Date.now();
	const onlineCount = room ? room.members.filter((m) => m.online || m.state !== "offline").length : 0;

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-inspector-room-view={cleanRoom}>
			<div className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-line px-2.5">
				<div className="flex min-w-0 items-center gap-1.5">
					<button
						type="button"
						onClick={onBack}
						aria-label="Back to Inspector"
						data-inspector-back=""
						{...tip("Back to Inspector")}
						className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:size-11"
					>
						<ArrowLeft {...uiIcon(14)} />
					</button>
					<span className="truncate font-sans text-ui font-semibold text-ink">#{sanitize(cleanRoom)}</span>
					{room && (
						<span className="shrink-0 font-sans text-meta text-subtle tnum">
							{onlineCount}/{room.members.length}
						</span>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-0.5">
					{onOpenFullRoom && (
						<button
							type="button"
							onClick={() => onOpenFullRoom(cleanRoom)}
							aria-label={`Open #${cleanRoom} full view`}
							data-inspector-open-full-room={cleanRoom}
							{...tip("Open full Chatrooms view")}
							className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 font-sans text-meta font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:h-11"
						>
							<span>Full</span>
							<ExternalLink {...uiIcon(14)} />
						</button>
					)}
					<button
						type="button"
						onClick={onClose}
						aria-label="Close inspector"
						data-highlights-close=""
						{...tip("Hide inspector")}
						className="flex size-6 items-center justify-center rounded-sm text-subtle transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:size-11"
					>
						<X {...uiIcon(14)} />
					</button>
				</div>
			</div>

			<div ref={feedRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-2.5 select-text" data-inspector-room-feed="">
				{loading && messages.length === 0 ? (
					<p className="py-6 text-center text-meta text-subtle">Loading messages…</p>
				) : loadError && messages.length === 0 ? (
					<div role="alert" className="rounded-sm bg-red-soft px-2.5 py-2 text-meta text-red">
						{loadError}
					</div>
				) : messages.length === 0 ? (
					<p className="py-6 text-center text-meta text-subtle">No messages in #{sanitize(cleanRoom)} yet.</p>
				) : (
					messages.map((msg) => {
						const parent = msg.replyTo ? messageById.get(msg.replyTo) : undefined;
						const atMs = Date.parse(msg.at) || now;
						return (
							<div key={msg.id} className="space-y-1" data-inspector-room-msg={msg.id}>
								<div className="flex items-baseline justify-between gap-2 text-meta">
									<span className="truncate font-semibold text-ink">{senderName(msg.from)}</span>
									<time className="shrink-0 text-meta text-subtle tnum" title={formatDateTime(msg.at)}>
										{shortAgo(atMs, now)}
									</time>
								</div>
								{parent && (
									<div className="truncate rounded-xs border-l-2 border-l-ink/30 bg-soft px-2 py-0.5 text-meta text-muted">
										{senderName(parent.from)}: {plainLine(parent.text)}
									</div>
								)}
								<div className="font-reading text-ui leading-[1.5] text-ink">
									<Markdown text={msg.text} highlightMentions />
								</div>
								{msg.notified && msg.notified.length > 0 && (
									<div className="text-meta text-subtle">Notified {names(msg.notified)}</div>
								)}
							</div>
						);
					})
				)}
			</div>

			{api && (
				<form
					className="shrink-0 space-y-1.5 border-t border-line bg-page px-2.5 py-2"
					onSubmit={(event) => {
						event.preventDefault();
						void handleSend();
					}}
				>
					{room && room.members.length > 0 && (
						<div data-inspector-notify-bar="" className="flex flex-wrap items-center gap-1 text-meta max-sm:flex-nowrap max-sm:overflow-x-auto">
							<span className="text-subtle max-sm:shrink-0">Notify</span>
							<button
								type="button"
								onClick={() => toggleMention("all")}
								aria-pressed={selectedMentions.has("all")}
								className={cn(
									"inline-flex h-6 items-center rounded-xs px-1.5 font-medium transition-colors duration-[120ms] max-sm:h-11 max-sm:shrink-0 max-sm:whitespace-nowrap",
									selectedMentions.has("all") ? "bg-accent text-on-accent" : "bg-soft text-muted hover:bg-hover hover:text-ink",
								)}
							>
								@all
							</button>
							{room.members.slice(0, 6).map((m) => {
								const active = selectedMentions.has("all") || selectedMentions.has(m.sessionId);
								const isRep = m.sessionId === room.representative;
								return (
									<button
										key={m.sessionId}
										type="button"
										onClick={() => toggleMention(m.sessionId)}
										aria-pressed={active}
										className={cn(
											"inline-flex h-6 max-w-[160px] items-center gap-1 rounded-xs px-1.5 font-medium transition-colors duration-[120ms] max-sm:h-11 max-sm:shrink-0 max-sm:whitespace-nowrap",
											active ? "bg-accent text-on-accent" : "bg-soft text-muted hover:bg-hover hover:text-ink",
										)}
									>
										<span className="truncate">{relayName(m)}</span>
										{isRep && <RepBadge inverted={active} />}
									</button>
								);
							})}
						</div>
					)}
					<div className="flex items-center gap-1.5 rounded-sm border border-line bg-raised px-2 py-1 focus-within:border-blue-glyph">
						{/* One line to look at. A draft from the full view can have more, which an <input> would join. */}
						<PlainTextarea
							{...fieldProps}
							ref={inputRef}
							rows={1}
							wrap="off"
							enterKeyHint="send"
							value={text}
							onChange={(e) => {
								setText(e.target.value);
								setSendError(null);
							}}
							onKeyDown={(event) => {
								if (event.key !== "Enter" || composingRef.current || isComposing(event)) return;
								event.preventDefault();
								void handleSend();
							}}
							placeholder={`Reply in #${cleanRoom}…`}
							aria-label={`Reply in #${cleanRoom}`}
							data-inspector-room-input=""
							className="block min-w-0 flex-1 resize-none overflow-hidden bg-transparent font-reading text-ui text-ink outline-none placeholder:text-subtle"
						/>
						<button
							type="submit"
							disabled={sending || !text.trim()}
							data-inspector-room-send=""
							aria-label="Send message"
							className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent transition-opacity duration-[120ms] hover:opacity-90 disabled:opacity-35 max-sm:size-11"
						>
							<ArrowUp {...uiIcon(14)} />
						</button>
					</div>
					{sendError && (
						<p role="alert" className="text-meta text-red">
							{sendError}
						</p>
					)}
				</form>
			)}
		</div>
	);
}

function MemoryNoteDrillCard({
	note,
	expanded,
	onToggle,
	now,
}: {
	note: InspectorMemoryItem;
	expanded: boolean;
	onToggle: () => void;
	now: number;
}) {
	const { copied, copy } = useCopyFeedback(1_400);
	const refTime = note.referredAt > 0 ? shortAgo(note.referredAt, now) : shortAgo(Date.parse(note.updatedAt) || now, now);
	const scopeTag = note.scopeKind === "room" ? `#${note.scopeLabel}` : note.scopeLabel;
	return (
		<div
			className="rounded-sm bg-soft/75 transition-colors duration-[120ms] hover:bg-soft"
			data-inspector-memory-card={note.id}
		>
			<button
				type="button"
				onClick={onToggle}
				aria-expanded={expanded}
				className="flex w-full flex-col gap-1 rounded-sm px-2.5 py-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-blue-glyph max-sm:min-h-11"
			>
				<div className="flex items-start justify-between gap-2">
					<span className="font-reading text-ui leading-[1.35] font-medium text-ink">{note.title}</span>
					{note.sessionAction === "saved" ? (
						<span className="shrink-0 rounded-xs bg-green-soft px-1.5 py-px font-sans text-meta font-medium text-green">
							saved
						</span>
					) : note.sessionAction === "read" ? (
						<span className="shrink-0 rounded-xs bg-blue-soft px-1.5 py-px font-sans text-meta font-medium text-blue">
							read
						</span>
					) : note.tier === "archival" ? (
						<span className="shrink-0 rounded-xs bg-yellow-soft px-1.5 py-px font-sans text-meta font-medium text-yellow">
							archival
						</span>
					) : null}
				</div>
				{note.hook && (
					<p className={cn("text-meta leading-[1.4] text-muted", !expanded && "truncate")}>{note.hook}</p>
				)}
				<div className="flex items-center justify-between gap-2 font-sans text-meta text-subtle tnum">
					<span className="inline-flex min-w-0 items-center gap-1.5">
						<span className="truncate">{scopeTag}</span>
						{note.provenance && <span className="shrink-0 opacity-75">{note.provenance}</span>}
					</span>
					<span className="shrink-0">{note.lastUsedAt || note.sessionAction ? `used ${refTime}` : refTime}</span>
				</div>
			</button>

			{expanded && (
				<div className="border-t border-line/70 px-2.5 pt-2 pb-2.5 select-text">
					{note.body ? (
						<div className="max-h-48 overflow-y-auto font-reading text-meta leading-[1.55] text-ink">
							<Markdown text={note.body} />
						</div>
					) : (
						<p className="text-meta text-subtle">No additional note body.</p>
					)}
					<div className="mt-2 flex items-center justify-between gap-2 font-sans text-meta text-subtle">
						<span className="mono truncate">{note.id}</span>
						<button
							type="button"
							onClick={() => void copy([note.title, note.hook, note.body].filter(Boolean).join("\n\n"))}
							className="inline-flex h-6 shrink-0 items-center gap-1 rounded-xs px-1.5 font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:h-11"
						>
							{copied ? <Check {...uiIcon(14)} /> : <Copy {...uiIcon(14)} />}
							<span>{copied ? "Copied" : "Copy"}</span>
						</button>
					</div>
				</div>
			)}
		</div>
	);
}

function scopeTabLabel(scope: MemoryScopeSummary): string {
	if (scope.kind === "user") return "User";
	if (scope.kind === "room") return `#${sanitize(scope.label)}`;
	return sanitize(scope.label);
}

export function InspectorMemoryDrilldown({
	memory,
	initialNoteId,
	initialScopeKey,
	onBack,
	onClose,
	onOpenFullMemory,
}: {
	memory: InspectorMemoryData;
	initialNoteId?: string;
	initialScopeKey?: string;
	onBack: () => void;
	onClose: () => void;
	onOpenFullMemory?: (scopeKey?: string) => void;
}) {
	const visibleScopes = memory.scopes.length > 0 ? memory.scopes : memory.allScopes;
	const [activeTab, setActiveTab] = useState<string>(() => {
		if (initialNoteId && memory.recentlyReferred.some((n) => n.id === initialNoteId)) return "__recent__";
		if (initialScopeKey && visibleScopes.some((s) => s.key === initialScopeKey)) return initialScopeKey;
		return memory.recentlyReferred.length > 0 ? "__recent__" : (visibleScopes[0]?.key ?? "__recent__");
	});
	const [expandedId, setExpandedId] = useState<string | null>(initialNoteId ?? null);
	const [query, setQuery] = useState("");
	const now = Date.now();

	const activeScope = activeTab === "__recent__" ? undefined : visibleScopes.find((s) => s.key === activeTab);
	useEffect(() => {
		if (activeScope && !memory.notesByScope.has(activeScope.key)) {
			memory.loadScope?.(activeScope.key);
		}
	}, [activeScope, memory]);

	const rawList: readonly InspectorMemoryItem[] =
		activeTab === "__recent__" ? memory.recentlyReferred : (memory.notesByScope.get(activeTab) ?? []);

	const needle = query.trim().toLowerCase();
	const filtered = useMemo(
		() =>
			needle
				? rawList.filter(
						(n) =>
							n.title.toLowerCase().includes(needle)
							|| n.hook.toLowerCase().includes(needle)
							|| n.body.toLowerCase().includes(needle),
					)
				: rawList,
		[rawList, needle],
	);

	const budgetLine = useMemo(() => {
		if (!activeScope || activeScope.indexLines === undefined) return null;
		const limit = activeScope.limitLines ?? DEFAULT_LIMIT_LINES;
		const pct = Math.min(100, Math.max(0, (activeScope.indexLines / Math.max(1, limit)) * 100));
		return { label: `${activeScope.indexLines} / ${limit} lines`, pct, over: activeScope.indexLines > limit };
	}, [activeScope]);

	const manageScopeKey = activeScope?.key ?? visibleScopes[0]?.key;

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-inspector-memory-view="">
			<div className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-line px-2.5">
				<div className="flex min-w-0 items-center gap-1.5">
					<button
						type="button"
						onClick={onBack}
						aria-label="Back to Inspector"
						data-inspector-back=""
						{...tip("Back to Inspector")}
						className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:size-11"
					>
						<ArrowLeft {...uiIcon(14)} />
					</button>
					<span className="truncate font-sans text-ui font-semibold text-ink">Memory</span>
				</div>
				<div className="flex shrink-0 items-center gap-0.5">
					{onOpenFullMemory && (
						<button
							type="button"
							onClick={() => onOpenFullMemory(manageScopeKey)}
							aria-label="Open Memory in Archive"
							data-inspector-open-full-memory=""
							{...tip("Open Memory & Dream history")}
							className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 font-sans text-meta font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:h-11"
						>
							<span>Manage</span>
							<ExternalLink {...uiIcon(14)} />
						</button>
					)}
					<button
						type="button"
						onClick={onClose}
						aria-label="Close inspector"
						data-highlights-close=""
						{...tip("Hide inspector")}
						className="flex size-6 items-center justify-center rounded-sm text-subtle transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:size-11"
					>
						<X {...uiIcon(14)} />
					</button>
				</div>
			</div>

			<div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line px-2.5 py-1.5">
				<button
					type="button"
					onClick={() => setActiveTab("__recent__")}
					data-memory-scope-tab="recent"
					className={cn(
						"inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-2 font-sans text-meta font-medium transition-colors duration-[120ms] max-sm:h-11",
						activeTab === "__recent__" ? "bg-accent-soft text-ink" : "text-muted hover:bg-hover hover:text-ink",
					)}
				>
					<span>Recent</span>
					<span className="text-meta text-subtle tnum">{memory.recentlyReferred.length}</span>
				</button>
				{visibleScopes.map((scope) => {
					const active = activeTab === scope.key;
					const count = memory.notesByScope.get(scope.key)?.length ?? scope.noteCount;
					return (
						<button
							key={scope.key}
							type="button"
							onClick={() => {
								setActiveTab(scope.key);
								if (!memory.notesByScope.has(scope.key)) memory.loadScope?.(scope.key);
							}}
							data-memory-scope-tab={scope.key}
							className={cn(
								"inline-flex h-6 max-w-[140px] shrink-0 items-center gap-1 rounded-sm px-2 font-sans text-meta font-medium transition-colors duration-[120ms] max-sm:h-11",
								active ? "bg-accent-soft text-ink" : "text-muted hover:bg-hover hover:text-ink",
							)}
						>
							<span className="truncate">{scopeTabLabel(scope)}</span>
							<span className="text-meta text-subtle tnum">{count}</span>
						</button>
					);
				})}
			</div>

			<div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-2.5">
				{rawList.length > 4 && (
					<PlainInput
						type="search"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder="Filter notes…"
						aria-label="Filter memory notes"
						className="h-7 w-full rounded-sm border border-line bg-raised px-2.5 font-sans text-meta text-ink outline-none placeholder:text-subtle focus-visible:border-blue-glyph max-sm:h-11"
					/>
				)}

				{budgetLine && (
					<div className="space-y-1">
						<div className="flex items-center justify-between font-sans text-meta text-subtle tnum">
							<span>Pinned index budget</span>
							<span className={budgetLine.over ? "text-red" : undefined}>{budgetLine.label}</span>
						</div>
						<div className="h-[3px] overflow-hidden rounded-full bg-hover">
							<div
								className={cn("h-full rounded-full", budgetLine.over ? "bg-red-glyph" : "bg-ink/45")}
								style={{ width: `${budgetLine.pct}%` }}
							/>
						</div>
					</div>
				)}

				{memory.loading && filtered.length === 0 ? (
					<p className="py-6 text-center text-meta text-subtle">Loading memory…</p>
				) : filtered.length === 0 ? (
					<p className="py-6 text-center text-meta text-subtle">
						{needle
							? `No notes match “${query.trim()}”.`
							: activeTab === "__recent__"
								? "No memories referred to recently."
								: "No notes in this scope yet."}
					</p>
				) : (
					filtered.map((note) => (
						<MemoryNoteDrillCard
							key={note.id}
							note={note}
							expanded={expandedId === note.id}
							onToggle={() => setExpandedId((cur) => (cur === note.id ? null : note.id))}
							now={now}
						/>
					))
				)}
			</div>
		</div>
	);
}
