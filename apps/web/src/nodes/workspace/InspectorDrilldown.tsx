import { QueryClientContext } from "@tanstack/react-query";
import { ArrowLeft, ArrowUp, ArrowUpRight, Check, Copy, ExternalLink, Hash, RefreshCw, RotateCw, Square, X } from "lucide-react";
import { type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { MessageText } from "../../components/DocumentEmbed";
import { FileTypeIcon } from "../../components/FileTypeIcon";
import { uiIcon } from "../../components/icons";
import { Markdown } from "../../components/Markdown";
import { formatError, names, senderName, threadSelectionKey } from "../../components/messenger/helpers";
import { RepBadge } from "../../components/messenger/primitives";
import { draftMessage, refusedLine, toggleMention, useThreadDraft } from "../../components/messenger/useThreadDraft";
import {
	Button,
	ComposerSubmitButton,
	cn,
	IconButton,
	Input,
	MetaLine,
	Pressable,
	StatusDot,
	StatusLabel,
	type StatusTone,
	Textarea,
} from "../../components/ui";
import { Tabs, TabsList, TabsTab } from "../../components/ui/tabs";
import { ApiContext } from "../../lib/api";
import { useCopyFeedback } from "../../lib/clipboard";
import { isComposing } from "../../lib/composition";
import { formatDateTime } from "../../lib/format";
import { plainLine, RELAY_POLL_MS, RELAY_ROOMS_KEY, relayName, relayRoomKey } from "../../lib/relay";
import { sendRelayIdempotent } from "../../lib/relaySend";
import type { MemoryScopeSummary, RelayRoom, RelayRoomMessage } from "../../lib/types";
import { tip } from "../chrome/Tooltips";
import { sanitize } from "../contract";
import type { ThreadDraftMeta } from "../message-drafts";
import type { AgentChatroomSummary } from "./hud/types";
import { shortAgo } from "./inbox";
import type { InspectorMemoryData, InspectorMemoryItem } from "./inspectorMemory";
import { ThreadDraft } from "./sidebarShared";
import { WorkingRing } from "./status";

/** What a draft from the full view has that the small one cannot show or change. */
function draftExtras(meta: ThreadDraftMeta | undefined): string {
	const count = meta?.documents?.length ?? 0;
	return [
		...(count > 0 ? [`${count} ${count === 1 ? "document" : "documents"} attached`] : []),
		...(meta?.urgent ? ["Urgent"] : []),
		...(meta?.replyTo ? [meta.replyTo.sender ? `Reply to ${sanitize(meta.replyTo.sender)}` : "Reply"] : []),
	].join(" · ");
}

const MINI_ROOM_LIMIT = 30;
const DEFAULT_LIMIT_LINES = 200;

interface DrilldownOpenFull {
	label: string;
	shortLabel: string;
	tipText: string;
	dataAttrName: string;
	dataAttrValue: string;
	onClick: () => void;
}

export function DrilldownHeader({
	sheet,
	title,
	meta,
	onBack,
	onClose,
	openFull,
}: {
	sheet: boolean;
	title: string;
	meta?: ReactNode;
	onBack: () => void;
	onClose: () => void;
	openFull?: DrilldownOpenFull;
}) {
	if (sheet) {
		return (
			<div className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-line pr-2 pl-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<IconButton
						label="Back to Inspector"
						type="button"
						onClick={onBack}
						data-inspector-back=""
						{...tip("Back to Inspector")}
						className="max-sm:size-11"
					>
						<ArrowLeft {...uiIcon(14)} />
					</IconButton>
					<span className="truncate font-sans text-ui font-semibold text-ink">{title}</span>
					{meta}
				</div>
				<div className="flex shrink-0 items-center gap-0.5">
					{openFull && (
						<Button
							variant="ghost"
							size="xs"
							type="button"
							onClick={openFull.onClick}
							aria-label={openFull.label}
							{...{ [openFull.dataAttrName]: openFull.dataAttrValue }}
							{...tip(openFull.tipText)}
							className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 font-sans text-meta font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:h-11"
						>
							<span>{openFull.shortLabel}</span>
							<ExternalLink {...uiIcon(14)} />
						</Button>
					)}
					<IconButton
						label="Close inspector"
						type="button"
						onClick={onClose}
						data-highlights-close=""
						{...tip("Hide inspector")}
						className="max-sm:size-11"
					>
						<X {...uiIcon(14)} />
					</IconButton>
				</div>
			</div>
		);
	}
	return (
		<div className="flex shrink-0 items-center justify-between gap-1 px-1.5 pt-1.5">
			<div className="flex h-7 min-w-0 flex-1 items-center gap-1">
				<IconButton
					label="Back to Inspector"
					type="button"
					onClick={onBack}
					data-inspector-back=""
					{...tip("Back to Inspector")}
					size="icon-xs"
				>
					<ArrowLeft {...uiIcon(14)} />
				</IconButton>
				<span className="min-w-0 truncate font-sans text-ui font-medium text-ink">{title}</span>
				{meta}
			</div>
			{openFull && (
				<Button
					variant="ghost"
					size="xs"
					type="button"
					onClick={openFull.onClick}
					aria-label={openFull.label}
					{...{ [openFull.dataAttrName]: openFull.dataAttrValue }}
					{...tip(openFull.tipText)}
					className="-mr-1 inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 font-sans text-meta font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
				>
					<span>{openFull.shortLabel}</span>
					<ArrowUpRight {...uiIcon(14)} />
				</Button>
			)}
		</div>
	);
}

export function InspectorRoomDrilldown({
	roomName,
	sheet = false,
	onBack,
	onClose,
	onOpenFullRoom,
}: {
	roomName: string;
	sheet?: boolean;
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
	const { text, meta, changeMeta, waiting, setText, composingRef, send, fieldProps } = useThreadDraft(
		threadSelectionKey({ kind: "room", room: cleanRoom }),
		inputRef,
	);
	const message = draftMessage(text, meta);
	const empty = message.text.trim() === "";
	const mentions = meta?.mentions ?? [];
	const extras = draftExtras(meta);
	const [sending, setSending] = useState(false);
	const [sendError, setSendError] = useState<{ message: string; refused?: string } | null>(null);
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

	const handleSend = async () => {
		if (!api || empty || sending || composingRef.current) return;
		setSending(true);
		setSendError(null);
		const entry = send();
		try {
			await sendRelayIdempotent(api, { room: cleanRoom, ...message }, { ...(entry ? { id: entry.id, sentAt: entry.sentAt } : {}) });
			entry?.taken();
			if (queryClient) {
				void queryClient.invalidateQueries({ queryKey: RELAY_ROOMS_KEY });
				void queryClient.invalidateQueries({ queryKey: relayRoomKey(cleanRoom) });
			}
			await fetchRoom(true);
		} catch (cause) {
			entry?.failed();
			setSendError({ message: formatError(cause), refused: entry?.id });
		} finally {
			setSending(false);
		}
	};

	const now = Date.now();
	const onlineCount = room ? room.members.filter((m) => m.online || m.state !== "offline").length : 0;

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-inspector-room-view={cleanRoom}>
			<DrilldownHeader
				sheet={sheet}
				title={`#${sanitize(cleanRoom)}`}
				meta={
					room ? (
						<span className="shrink-0 font-sans text-meta text-muted tnum">
							{onlineCount}/{room.members.length}
						</span>
					) : undefined
				}
				onBack={onBack}
				onClose={onClose}
				{...(onOpenFullRoom
					? {
							openFull: {
								label: `Open #${cleanRoom} full view`,
								shortLabel: "Full",
								tipText: "Open full Chatrooms view",
								dataAttrName: "data-inspector-open-full-room",
								dataAttrValue: cleanRoom,
								onClick: () => onOpenFullRoom(cleanRoom),
							},
						}
					: {})}
			/>

			<div ref={feedRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-2.5 select-text" data-inspector-room-feed="">
				{loading && messages.length === 0 ? (
					<p className="py-6 text-center text-meta text-muted">Loading messages…</p>
				) : loadError && messages.length === 0 ? (
					<div role="alert" className="rounded-sm bg-red-soft px-2.5 py-2 text-meta text-red">
						{loadError}
					</div>
				) : messages.length === 0 ? (
					<p className="py-6 text-center text-meta text-muted">No messages in #{sanitize(cleanRoom)} yet.</p>
				) : (
					messages.map((msg) => {
						const parent = msg.replyTo ? messageById.get(msg.replyTo) : undefined;
						const atMs = Date.parse(msg.at) || now;
						return (
							<div key={msg.id} className="space-y-1" data-inspector-room-msg={msg.id}>
								<div className="flex items-baseline justify-between gap-2 text-meta">
									<span className="truncate font-semibold text-ink">{senderName(msg.from)}</span>
									<time className="shrink-0 text-meta text-muted tnum" title={formatDateTime(msg.at)}>
										{shortAgo(atMs, now)}
									</time>
								</div>
								{parent && (
									<div className="truncate rounded-xs border-l-2 border-l-ink/30 bg-soft px-2 py-0.5 text-meta text-muted">
										{senderName(parent.from)}: {plainLine(parent.text)}
									</div>
								)}
								<div className="font-reading text-ui leading-[1.5] text-ink">
									<MessageText text={msg.text} />
								</div>
								{msg.notified && msg.notified.length > 0 && <div className="text-meta text-muted">Notified {names(msg.notified)}</div>}
							</div>
						);
					})
				)}
			</div>

			{api && (
				<form
					className="shrink-0 space-y-1.5 border-t border-line px-3 py-2"
					onSubmit={(event) => {
						event.preventDefault();
						void handleSend();
					}}
				>
					{room && room.members.length > 0 && (
						<div
							data-inspector-notify-bar=""
							className="flex flex-wrap items-center gap-1 text-meta max-sm:flex-nowrap max-sm:overflow-x-auto"
						>
							<span className="text-muted max-sm:shrink-0">Notify</span>
							<Pressable
								variant="chip"
								type="button"
								onClick={() => changeMeta((now) => toggleMention(now, "all"))}
								aria-pressed={mentions.includes("all")}
								className={cn(
									"inline-flex h-6 items-center rounded-xs px-1.5 font-medium transition-colors duration-[120ms] max-sm:h-11 max-sm:shrink-0 max-sm:whitespace-nowrap",
									mentions.includes("all") ? "bg-accent text-on-accent" : "bg-soft text-muted hover:bg-hover hover:text-ink",
								)}
							>
								@all
							</Pressable>
							{/* The first six, and everybody chosen in the full view: nobody is notified unseen. */}
							{room.members
								.filter((m, index) => index < 6 || mentions.includes(m.sessionId))
								.map((m) => {
									const active = mentions.includes("all") || mentions.includes(m.sessionId);
									const isRep = m.sessionId === room.representative;
									return (
										<Pressable
											variant="chip"
											key={m.sessionId}
											type="button"
											onClick={() => changeMeta((now) => toggleMention(now, m.sessionId))}
											aria-pressed={active}
											className={cn(
												"inline-flex h-6 max-w-[160px] items-center gap-1 rounded-xs px-1.5 font-medium transition-colors duration-[120ms] max-sm:h-11 max-sm:shrink-0 max-sm:whitespace-nowrap",
												active ? "bg-accent text-on-accent" : "bg-soft text-muted hover:bg-hover hover:text-ink",
											)}
										>
											<span className="truncate">{relayName(m)}</span>
											{isRep && <RepBadge inverted={active} />}
										</Pressable>
									);
								})}
						</div>
					)}
					{extras && (
						<p data-inspector-draft-extras="" className="truncate text-meta text-muted">
							{extras}
						</p>
					)}
					<div className="flex min-h-7 items-center gap-1.5 rounded-sm border border-line bg-soft px-2 py-1 focus-within:border-blue-glyph">
						<Textarea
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
							className="max-h-24 min-h-0 flex-1 overflow-hidden border-0 bg-transparent px-0 py-0 font-reading text-ui shadow-none focus:border-transparent focus:shadow-none"
						/>
						<ComposerSubmitButton
							label="Send message"
							type="submit"
							disabled={sending || empty}
							data-inspector-room-send=""
							className="max-sm:size-11"
						>
							<ArrowUp {...uiIcon(14)} />
						</ComposerSubmitButton>
					</div>
					{sendError && (
						<p role="alert" className="text-meta text-red">
							{refusedLine(sendError.message, Boolean(sendError.refused && waiting?.has(sendError.refused)))}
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
		<div className={cn("rounded-sm transition-colors duration-[120ms]", expanded && "bg-soft")} data-inspector-memory-card={note.id}>
			<Pressable
				type="button"
				onClick={onToggle}
				aria-expanded={expanded}
				className="flex w-full flex-col items-stretch gap-1 rounded-sm px-2 py-2 text-left transition-colors duration-[120ms] hover:bg-hover max-sm:min-h-11"
			>
				<div className="flex items-start justify-between gap-2">
					<span className="font-reading text-ui leading-[1.35] font-medium text-ink">{note.title}</span>
					{note.sessionAction === "saved" ? (
						<span className="shrink-0 rounded-xs bg-green-soft px-1.5 py-px font-sans text-meta font-medium text-green">saved</span>
					) : note.sessionAction === "read" ? (
						<span className="shrink-0 rounded-xs bg-blue-soft px-1.5 py-px font-sans text-meta font-medium text-blue">read</span>
					) : note.tier === "archival" ? (
						<span className="shrink-0 rounded-xs bg-yellow-soft px-1.5 py-px font-sans text-meta font-medium text-yellow">archival</span>
					) : null}
				</div>
				{note.hook && <p className={cn("text-meta leading-[1.4] text-muted", !expanded && "truncate")}>{note.hook}</p>}
				<div className="flex items-center justify-between gap-2 font-sans text-meta text-muted tnum">
					<span className="inline-flex min-w-0 items-center gap-1.5">
						<span className="truncate">{scopeTag}</span>
						{note.provenance && <span className="shrink-0 opacity-75">{note.provenance}</span>}
					</span>
					<span className="shrink-0">{note.lastUsedAt || note.sessionAction ? `used ${refTime}` : refTime}</span>
				</div>
			</Pressable>

			{expanded && (
				<div className="px-2 pt-1 pb-2 select-text">
					{note.body ? (
						<div className="max-h-48 overflow-y-auto font-reading text-meta leading-[1.55] text-ink">
							<Markdown text={note.body} />
						</div>
					) : (
						<p className="text-meta text-muted">No additional note body.</p>
					)}
					<div className="mt-2 flex items-center justify-between gap-2 font-sans text-meta text-muted">
						<span className="mono truncate">{note.id}</span>
						<Button
							variant="ghost"
							size="xs"
							type="button"
							onClick={() => void copy([note.title, note.hook, note.body].filter(Boolean).join("\n\n"))}
							className="inline-flex h-6 shrink-0 items-center gap-1 rounded-xs px-1.5 font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:h-11"
						>
							{copied ? <Check {...uiIcon(14)} /> : <Copy {...uiIcon(14)} />}
							<span>{copied ? "Copied" : "Copy"}</span>
						</Button>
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
	sheet = false,
	initialNoteId,
	initialScopeKey,
	onBack,
	onClose,
	onOpenFullMemory,
}: {
	memory: InspectorMemoryData;
	sheet?: boolean;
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
						(n) => n.title.toLowerCase().includes(needle) || n.hook.toLowerCase().includes(needle) || n.body.toLowerCase().includes(needle),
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
			<DrilldownHeader
				sheet={sheet}
				title="Memory"
				onBack={onBack}
				onClose={onClose}
				{...(onOpenFullMemory
					? {
							openFull: {
								label: "Open Memory in Archive",
								shortLabel: "Manage",
								tipText: "Open Memory & Dream history",
								dataAttrName: "data-inspector-open-full-memory",
								dataAttrValue: "",
								onClick: () => onOpenFullMemory(manageScopeKey),
							},
						}
					: {})}
			/>

			<Tabs value={activeTab} onValueChange={setActiveTab} className="shrink-0 overflow-x-auto border-b border-line px-1.5 py-1.5">
				<TabsList variant="pill" aria-label="Memory scopes" className="gap-1">
					<TabsTab value="__recent__" data-memory-scope-tab="recent" className="h-6 shrink-0 px-2 text-meta max-sm:h-11">
						<span>Recent</span>
						<span className="text-meta text-muted tnum">{memory.recentlyReferred.length}</span>
					</TabsTab>
					{visibleScopes.map((scope) => {
						const count = memory.notesByScope.get(scope.key)?.length ?? scope.noteCount;
						return (
							<TabsTab
								key={scope.key}
								value={scope.key}
								onClick={() => {
									if (!memory.notesByScope.has(scope.key)) memory.loadScope?.(scope.key);
								}}
								data-memory-scope-tab={scope.key}
								className="h-6 max-w-[140px] shrink-0 px-2 text-meta max-sm:h-11"
							>
								<span className="truncate">{scopeTabLabel(scope)}</span>
								<span className="text-meta text-muted tnum">{count}</span>
							</TabsTab>
						);
					})}
				</TabsList>
			</Tabs>

			<div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-1.5">
				{rawList.length > 4 && (
					<Input
						type="search"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder="Filter notes…"
						aria-label="Filter memory notes"
						className="h-6 w-full text-meta max-sm:h-11"
					/>
				)}

				{budgetLine && (
					<div className="space-y-1">
						<div className="flex items-center justify-between font-sans text-meta text-muted tnum">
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
					<p className="py-6 text-center text-meta text-muted">Loading memory…</p>
				) : filtered.length === 0 ? (
					<p className="py-6 text-center text-meta text-muted">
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


function basenameOf(path: string): string {
	const clean = sanitize(path.trim());
	return clean.split(/[\\/]/).filter(Boolean).at(-1) ?? clean;
}

/** Strictly validates a process URL as http(s); rejects javascript:, file:, data:, credentials, and malformed URLs. */
export function safeProcessUrl(raw: string | undefined): string | undefined {
	const trimmed = (raw ?? "").trim();
	if (!trimmed) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		if (parsed.username || parsed.password) return undefined;
		return parsed.href;
	} catch {
		return undefined;
	}
}

/** Mirrors `apps/desktop/src/main/security.ts` external-open policy for process URLs. */
export function canOpenProcessUrlExternally(raw: string | undefined): boolean {
	const safe = safeProcessUrl(raw);
	if (!safe) return false;
	const parsed = new URL(safe);
	if (parsed.protocol === "https:") return true;
	if (parsed.protocol !== "http:") return false;
	const host = parsed.hostname.trim().toLowerCase();
	const loopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
	return loopback && Boolean(parsed.port);
}

function posNum(v: number | undefined): number {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function QuietDiffStat({ insertions, deletions }: { insertions: number | undefined; deletions: number | undefined }) {
	const ins = posNum(insertions);
	const del = posNum(deletions);
	if (!ins && !del) return null;
	return (
		<span className="shrink-0 font-sans text-meta text-muted tnum">
			{ins > 0 ? `+${ins}` : ""}
			{ins > 0 && del > 0 ? " " : ""}
			{del > 0 ? `−${del}` : ""}
		</span>
	);
}

function HeaderDiffStat({ added, removed }: { added: number | undefined; removed: number | undefined }) {
	if (typeof added !== "number" || typeof removed !== "number") return null;
	if (added <= 0 && removed <= 0) return null;
	return (
		<span className="shrink-0 font-sans text-meta tnum" data-inspector-changes-stat="">
			{added > 0 && <span className="text-green">+{added}</span>}
			{added > 0 && removed > 0 ? " " : null}
			{removed > 0 && <span className="text-red">−{removed}</span>}
		</span>
	);
}

export interface InspectorChangesDrilldownFile {
	path: string;
	insertions?: number | undefined;
	deletions?: number | undefined;
}

/** In-card Changes file list (`360px`) opened from the collapsed overview row. */
export function InspectorChangesDrilldown({
	files,
	diffStat,
	truncated = false,
	sheet = false,
	onSelectFile,
	onOpenCode,
	onBack,
	onClose,
}: {
	files: readonly InspectorChangesDrilldownFile[];
	diffStat?: { added?: number | undefined; removed?: number | undefined; files?: number | undefined } | undefined;
	truncated?: boolean;
	sheet?: boolean;
	onSelectFile?: ((path: string) => void) | undefined;
	onOpenCode?: (() => void) | undefined;
	onBack: () => void;
	onClose: () => void;
}) {
	return (
		<div className="flex min-h-0 flex-1 flex-col" data-inspector-changes-view="">
			<DrilldownHeader
				sheet={sheet}
				title="Changes"
				meta={
					<span className="flex shrink-0 items-center gap-1.5">
						<span className="font-sans text-meta text-muted tnum">
							{files.length}
							{truncated ? "+" : ""}
						</span>
						{!truncated && <HeaderDiffStat added={diffStat?.added} removed={diffStat?.removed} />}
					</span>
				}
				onBack={onBack}
				onClose={onClose}
				{...(onOpenCode
					? {
							openFull: {
								label: "Open Changes in Code",
								shortLabel: "Code",
								tipText: "Open Changes in Code",
								dataAttrName: "data-inspector-open-changes",
								dataAttrValue: "",
								onClick: onOpenCode,
							},
						}
					: {})}
			/>
			<div className="min-h-0 flex-1 overflow-y-auto p-1.5">
				<ul className="m-0 flex list-none flex-col gap-0.5 p-0" data-inspector-changes-files="">
					{files.map((file) => (
						<li key={file.path}>
							<Pressable
								variant="row"
								type="button"
								onClick={() => onSelectFile?.(file.path)}
								data-highlights-file={file.path}
								{...tip(sanitize(file.path))}
								className="h-7 w-full gap-2 rounded-sm px-2 text-ui text-ink duration-[120ms] select-none hover:bg-hover outline-none focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph"
							>
								<span className="inline-flex size-6 shrink-0 items-center justify-center">
									<FileTypeIcon path={file.path} size={14} />
								</span>
								<span className="min-w-0 flex-1 truncate">{basenameOf(file.path)}</span>
								<QuietDiffStat insertions={file.insertions} deletions={file.deletions} />
							</Pressable>
						</li>
					))}
				</ul>
			</div>
		</div>
	);
}

/** In-card joined Chatrooms list (`360px`) opened from the collapsed overview row. */
export function InspectorChatroomsDrilldown({
	chatrooms,
	loading = false,
	sheet = false,
	onSelectRoom,
	onOpenFull,
	onBack,
	onClose,
}: {
	chatrooms: readonly AgentChatroomSummary[];
	loading?: boolean;
	sheet?: boolean;
	onSelectRoom: (room: string) => void;
	onOpenFull?: (() => void) | undefined;
	onBack: () => void;
	onClose: () => void;
}) {
	const now = Date.now();
	return (
		<div className="flex min-h-0 flex-1 flex-col" data-inspector-chatrooms-view="">
			<DrilldownHeader
				sheet={sheet}
				title="Chatrooms"
				meta={<span className="shrink-0 font-sans text-meta text-muted tnum">{chatrooms.length}</span>}
				onBack={onBack}
				onClose={onClose}
				{...(onOpenFull
					? {
							openFull: {
								label: "Open Chatrooms",
								shortLabel: "Open",
								tipText: "Open Chatrooms",
								dataAttrName: "data-highlights-chatrooms-open",
								dataAttrValue: "",
								onClick: onOpenFull,
							},
						}
					: {})}
			/>
			<div className="min-h-0 flex-1 overflow-y-auto p-1.5">
				{chatrooms.length === 0 ? (
					<p className="px-2 py-3 font-sans text-meta text-muted" data-highlights-chatrooms-empty="">
						{loading ? "Loading…" : "No rooms yet"}
					</p>
				) : (
					<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
						{chatrooms.map((room) => {
							const cleanRoom = sanitize(room.room.replace(/^#/, ""));
							const cleanSender = room.lastSender ? sanitize(room.lastSender.replace(/^@/, "")) : "";
							const cleanPreview = room.lastPreview ? sanitize(room.lastPreview) : "";
							const unread = room.unread > 0;
							const relTime = typeof room.lastAt === "number" && Number.isFinite(room.lastAt) ? shortAgo(room.lastAt, now) : "";
							const roomKey = threadSelectionKey({ kind: "room", room: room.room.trim().replace(/^#/, "") });
							const hasPreview = unread && Boolean(cleanPreview || relTime);
							const tipText = `#${cleanRoom} — ${room.peerCount} ${room.peerCount === 1 ? "agent" : "agents"}${room.isRep ? ", rep: you" : ""}`;
							return (
								<li key={room.room}>
									<Pressable
										variant="stack"
										type="button"
										onClick={() => onSelectRoom(room.room)}
										data-highlights-chatroom={room.room}
										{...tip(tipText)}
										className={cn(
											"w-full min-w-0 gap-0 rounded-sm px-2 text-ui text-ink duration-[120ms] select-none hover:bg-hover outline-none focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph",
											hasPreview ? "gap-0" : "h-7 gap-2",
										)}
									>
										<span className="flex h-7 items-center gap-2">
											<span className="inline-flex size-6 shrink-0 items-center justify-center">
												{unread ? (
													<span className="size-1.5 rounded-full bg-blue-glyph" aria-hidden="true" />
												) : (
													<Hash {...uiIcon(14)} className="shrink-0 text-muted" />
												)}
											</span>
											<span className={cn("min-w-0 flex-1 truncate", unread && "font-medium")}>{cleanRoom}</span>
											<span className="flex shrink-0 items-center gap-1.5 font-sans text-meta text-muted tnum">
												<ThreadDraft threadKey={roomKey} />
												{unread ? (
													<span data-chatroom-unread={room.unread} className="font-medium text-blue">
														{room.unread} new
													</span>
												) : relTime ? (
													<span>{relTime}</span>
												) : null}
											</span>
										</span>
										{hasPreview && (
											<span className="flex items-center gap-1.5 pb-1 pl-8">
												{cleanPreview && (
													<span className="min-w-0 flex-1 truncate font-reading text-meta text-muted" data-chatroom-preview="">
														{cleanSender && <span className="font-mono text-meta text-ink">@{cleanSender}</span>}
														{cleanSender ? ": " : ""}
														{cleanPreview}
													</span>
												)}
												{relTime && <span className="shrink-0 font-sans text-meta text-muted tnum">{relTime}</span>}
											</span>
										)}
									</Pressable>
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</div>
	);
}

export interface InspectorProcessItem {
	id: string;
	name: string;
	command?: string;
	cwd?: string;
	status: string;
	kind?: "service" | "task";
	urls: readonly string[];
	startedAt?: number;
	endedAt?: number;
	exitCode?: number | null;
	signal?: string | null;
	pid?: number;
	restarts?: number;
	logBytes?: number;
}

export interface InspectorProcessLogsState {
	text?: string;
	truncated?: boolean;
	loading?: boolean;
	error?: string;
}

const LIVE_PROCESS_STATUSES: ReadonlySet<string> = new Set(["starting", "running", "ready", "stopping"]);
const FAILED_PROCESS_STATUSES: ReadonlySet<string> = new Set(["failed", "error"]);

export function processStatusTone(status: string, exitCode?: number | null, signal?: string | null): StatusTone {
	const lower = status.trim().toLowerCase();
	if (LIVE_PROCESS_STATUSES.has(lower)) return "blue";
	if (FAILED_PROCESS_STATUSES.has(lower)) return "red";
	if (lower === "exited" && ((typeof exitCode === "number" && exitCode !== 0) || (exitCode == null && Boolean(signal)))) return "red";
	return "neutral";
}

function processStatusText(process: InspectorProcessItem): string {
	const lower = process.status.trim().toLowerCase();
	if (lower === "exited") {
		if (process.signal) return `exit ${process.signal}`;
		if (typeof process.exitCode === "number") return `exit ${process.exitCode}`;
		return "exited";
	}
	return lower;
}

function processUptime(process: InspectorProcessItem, now: number): string | undefined {
	if (typeof process.startedAt !== "number" || !Number.isFinite(process.startedAt) || process.startedAt <= 0) return undefined;
	const end = typeof process.endedAt === "number" && Number.isFinite(process.endedAt) && process.endedAt > 0 ? process.endedAt : now;
	const elapsedMs = Math.max(0, end - process.startedAt);
	if (elapsedMs < 60_000) return `${Math.max(0, Math.floor(elapsedMs / 1000))}s`;
	return shortAgo(now - elapsedMs, now);
}

/** In-card Process log tail drilldown (`360px`) backed by capability-gated `agent.process`. */
export function InspectorProcessDrilldown({
	process: proc,
	processId,
	sheet = false,
	logs,
	pending,
	canControl,
	connected,
	botControlled,
	onRefresh,
	onRestart,
	onStop,
	onOpenUrl,
	canOpenUrl,
	onBack,
	onClose,
}: {
	process: InspectorProcessItem | undefined;
	processId: string;
	sheet?: boolean;
	logs?: InspectorProcessLogsState | undefined;
	pending?: { stop?: boolean; restart?: boolean; logs?: boolean } | undefined;
	canControl: boolean;
	connected: boolean;
	botControlled: boolean;
	onRefresh: () => void;
	onRestart: () => void;
	onStop: () => void;
	onOpenUrl: (url: string) => void;
	canOpenUrl?: ((url: string) => boolean) | undefined;
	onBack: () => void;
	onClose: () => void;
}) {
	const now = Date.now();
	const live = proc ? LIVE_PROCESS_STATUSES.has(proc.status.trim().toLowerCase()) : false;
	const tone = proc ? processStatusTone(proc.status, proc.exitCode, proc.signal) : "neutral";
	const statusLabel = proc ? processStatusText(proc) : "unavailable";
	const uptime = proc ? processUptime(proc, now) : undefined;
	const controlReason = botControlled ? "Take over the agent to control processes" : !connected ? "Reconnect to control processes" : undefined;
	const controlDisabled = !connected || botControlled || Boolean(pending?.stop || pending?.restart || pending?.logs);
	const refreshDisabled = !connected || Boolean(pending?.logs);
	return (
		<div className="flex min-h-0 flex-1 flex-col" data-inspector-process-view={processId}>
			<DrilldownHeader
				sheet={sheet}
				title={proc?.name ?? "Process"}
				meta={proc ? <StatusDot tone={tone} size="sm" pulse={false} label={statusLabel} /> : undefined}
				onBack={onBack}
				onClose={onClose}
			/>
			<div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-2.5">
				{proc ? (
					<>
						<div className="space-y-1.5 px-0.5">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<StatusLabel tone={tone} data-inspector-process-status={proc.status}>
									{statusLabel}
								</StatusLabel>
								{canControl && (
									<div className="flex items-center gap-1">
										<Button
											variant="secondary"
											size="xs"
											type="button"
											disabled={controlDisabled}
											onClick={onRestart}
											data-inspector-process-restart=""
											{...tip(controlReason)}
										>
											{pending?.restart ? <WorkingRing size={14} /> : <RotateCw {...uiIcon(14)} className="shrink-0" />}
											<span>Restart</span>
										</Button>
										<Button
											variant="secondary"
											size="xs"
											type="button"
											disabled={controlDisabled || !live}
											onClick={onStop}
											data-inspector-process-stop=""
											{...tip(controlReason)}
											className="hover:bg-red/10 hover:text-red"
										>
											{pending?.stop ? <WorkingRing size={14} /> : <Square {...uiIcon(14)} className="shrink-0" />}
											<span>Stop</span>
										</Button>
									</div>
								)}
							</div>
							<MetaLine
								items={[
									typeof proc.pid === "number" ? `PID ${proc.pid}` : undefined,
									uptime ? `up ${uptime}` : undefined,
									proc.command,
								]}
							/>
							{controlReason && canControl && <p className="font-sans text-meta text-muted">{controlReason}</p>}
							{(() => {
								const safeUrls = proc.urls.map(safeProcessUrl).filter((url): url is string => Boolean(url));
								if (safeUrls.length === 0) return null;
								return (
									<div className="flex flex-wrap items-center gap-1" data-inspector-process-urls="">
										{safeUrls.map((url) => {
											const canOpen = canOpenUrl ? canOpenUrl(url) : canOpenProcessUrlExternally(url);
											return (
												<Pressable
													key={url}
													variant="chip"
													type="button"
													onClick={() => onOpenUrl(url)}
													data-inspector-process-url={url}
													data-inspector-process-url-action={canOpen ? "open" : "copy"}
													{...tip(canOpen ? `Open ${url}` : `Copy ${url}`)}
													className="inline-flex h-6 max-w-full items-center gap-1 rounded-xs bg-soft px-1.5 font-mono text-meta text-ink hover:bg-soft-hover"
												>
													<span className="min-w-0 truncate">{sanitize(url)}</span>
													{canOpen ? (
														<ArrowUpRight {...uiIcon(14)} className="shrink-0" />
													) : (
														<Copy {...uiIcon(14)} className="shrink-0" />
													)}
												</Pressable>
											);
										})}
									</div>
								);
							})()}
						</div>
						<div className="flex items-center justify-between gap-2 px-0.5">
							<span className="font-sans text-meta font-medium text-muted">Log tail</span>
							<Button
								variant="ghost"
								size="xs"
								type="button"
								disabled={refreshDisabled}
								onClick={onRefresh}
								data-inspector-process-refresh=""
							>
								{pending?.logs ? <WorkingRing size={14} /> : <RefreshCw {...uiIcon(14)} className="shrink-0" />}
								<span>Refresh</span>
							</Button>
						</div>
						<div className="rounded-sm bg-soft p-2 select-text" data-inspector-process-log-box="">
							{logs?.loading ? (
								<p className="font-sans text-meta text-muted">Loading logs…</p>
							) : logs?.error ? (
								<p role="alert" className="font-sans text-meta text-red">
									{logs.error}
								</p>
							) : logs?.text ? (
								<pre
									data-inspector-process-logs=""
									className="max-h-64 overflow-auto font-mono text-meta leading-[1.5] break-words whitespace-pre-wrap text-ink"
								>
									{sanitize(logs.text)}
								</pre>
							) : (
								<p className="font-sans text-meta text-muted">No log output yet.</p>
							)}
							{logs?.truncated && <p className="mt-1 font-sans text-meta text-muted">Showing the tail of the log.</p>}
						</div>
					</>
				) : (
					<p className="px-1 py-3 font-sans text-meta text-muted">This process is no longer available.</p>
				)}
			</div>
		</div>
	);
}
