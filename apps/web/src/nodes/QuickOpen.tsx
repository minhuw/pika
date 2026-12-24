import { File, Hash, MessageSquare, MessagesSquare, Pin, Search } from "lucide-react";
import { useDeferredValue, useMemo, useRef, useState } from "react";
import { UI_ICON_STROKE } from "../components/icons";
import { cx } from "../components/ui";
import { Combobox, ComboboxGroup, ComboboxGroupLabel, ComboboxInput, ComboboxItem, ComboboxList } from "../components/ui-shadcn/combobox";
import { Dialog, DialogContent } from "../components/ui-shadcn/dialog";
import { Tabs, TabsList, TabsTab } from "../components/ui-shadcn/tabs";
import { NodeRequestError } from "./channel";
import { homePath } from "./client";
import { sanitize, type TerminalInfo } from "./contract";
import { type FileListCache, sharedFileListCache, useNodeFileListQuery } from "./file-list-cache";
import { joinPath, type NodeFiles } from "./files";
import { fuzzyScore, rankPaths } from "./fuzzy";
import { type PaneMark, StatusGlyph } from "./workspace/status";
import { useDelayedPending } from "./workspace/useDelayedPending";

export interface QuickOpenThreadItem {
	key: string;
	id: string;
	label: string;
	subtitle?: string;
	nodeName?: string;
	mark?: PaneMark;
	updatedAt?: number;
}

export interface QuickOpenConversationItem {
	key: string;
	id: string;
	label: string;
	nodeName?: string;
	pinned?: boolean;
	updatedAt?: number;
}

export interface QuickOpenChatroomItem {
	name: string;
	topic?: string;
	kind?: "workspace" | "project" | "custom";
	memberCount: number;
	onlineCount: number;
}

type Listing =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "ready"; root: string; paths: readonly string[]; truncated: boolean }
	| { status: "failed"; root?: string; message: string };

type QuickOpenScope = "all" | "threads" | "conversations" | "chatrooms" | "files";

type QuickOpenRow =
	| { kind: "thread"; item: QuickOpenThreadItem }
	| { kind: "conversation"; item: QuickOpenConversationItem }
	| { kind: "chatroom"; item: QuickOpenChatroomItem }
	| { kind: "open-chatrooms" }
	| { kind: "file"; path: string; root: string };

const SHOWN = 50;
const ICON_PROPS = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

function quickOpenRowKey(row: QuickOpenRow): string {
	if (row.kind === "thread") return `thread:${row.item.key}`;
	if (row.kind === "conversation") return `conversation:${row.item.key}`;
	if (row.kind === "chatroom") return `chatroom:${row.item.name}`;
	if (row.kind === "open-chatrooms") return "action:open-chatrooms";
	return `file:${row.path}`;
}

function quickOpenRowLabel(row: QuickOpenRow): string {
	if (row.kind === "file") return row.path;
	if (row.kind === "chatroom") return `#${row.item.name}`;
	if (row.kind === "open-chatrooms") return "Open Chatrooms";
	return row.item.label;
}

function rankByFields<T>(
	query: string,
	items: readonly T[],
	primaryOf: (item: T) => string,
	secondaryOf: (item: T) => string,
	limit: number,
): T[] {
	const trimmed = query.trim();
	if (!trimmed) return items.slice(0, limit);
	const scored: Array<{ item: T; score: number; order: number }> = [];
	for (const [order, item] of items.entries()) {
		const primary = primaryOf(item);
		const secondary = secondaryOf(item);
		const primaryScore = fuzzyScore(trimmed, primary);
		const combinedScore = secondary ? fuzzyScore(trimmed, `${primary} ${secondary}`) : undefined;
		const best = primaryScore !== undefined ? Math.max(primaryScore + 2, combinedScore ?? -Infinity) : combinedScore;
		if (best !== undefined && Number.isFinite(best)) {
			scored.push({ item, score: best, order });
		}
	}
	scored.sort((a, b) => b.score - a.score || a.order - b.order);
	return scored.slice(0, limit).map((entry) => entry.item);
}

/**
 * Unified Quick Switcher: fuzzy-searches Agent threads, Conversations, and worktree files in a single
 * keyboard-first dialog. Backed by the shared SWR `FileListCache` so warm openings render at 0ms while
 * revalidating silently.
 */
export function QuickOpen({
	files,
	terminal,
	root: place,
	roots = [],
	home,
	cache = sharedFileListCache,
	threads = [],
	conversations = [],
	chatrooms = [],
	onPick,
	onPickThread,
	onPickConversation,
	onPickChatroom,
	onOpenChatrooms,
	onClose,
}: {
	files?: NodeFiles;
	/** The pane on screen, whose worktree is listed without `root`. */
	terminal?: TerminalInfo;
	/** The folder to list: the worktree on screen. */
	root?: string;
	/** The node's worktrees and folders, to find the pane's in. */
	roots?: readonly string[];
	home: string;
	/** Optional override for the shared SWR file list cache (primarily for tests). */
	cache?: FileListCache;
	/** Agent threads across connected nodes. */
	threads?: readonly QuickOpenThreadItem[];
	/** Repo-less conversations across connected nodes. */
	conversations?: readonly QuickOpenConversationItem[];
	/** Relay chatrooms across workspaces, projects, and custom rooms. */
	chatrooms?: readonly QuickOpenChatroomItem[];
	onPick?: (path: string) => void;
	onPickThread?: (key: string) => void;
	onPickConversation?: (key: string) => void;
	onPickChatroom?: (roomName: string) => void;
	onOpenChatrooms?: () => void;
	onClose: () => void;
}) {
	const hasFiles = Boolean(files && onPick);
	const hasChatrooms = Boolean(onPickChatroom || onOpenChatrooms);

	// Listed once per opening: the pane's later status changes do not list again.
	const [initialTarget] = useState(() => ({ place, terminal, roots }));
	const fileListQuery = useNodeFileListQuery({
		...(files ? { files } : {}),
		...(initialTarget.place ? { root: initialTarget.place } : {}),
		roots: initialTarget.roots,
		...(initialTarget.terminal ? { terminal: initialTarget.terminal } : {}),
		home,
		cache,
	});

	const listing = useMemo<Listing>(() => {
		if (!files) return { status: "idle" };
		if (fileListQuery.data) {
			return {
				status: "ready",
				root: fileListQuery.data.root,
				paths: fileListQuery.data.paths,
				truncated: fileListQuery.data.truncated,
			};
		}
		if (fileListQuery.isError) {
			const error = fileListQuery.error;
			const message =
				error instanceof NodeRequestError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
			return { status: "failed", message };
		}
		return { status: "loading" };
	}, [files, fileListQuery.data, fileListQuery.isError, fileListQuery.error]);

	const [scope, setScope] = useState<QuickOpenScope>("all");
	const [query, setQuery] = useState("");
	const deferredQuery = useDeferredValue(query);
	const [highlightedIndex, setHighlightedIndex] = useState(-1);
	const highlightedIndexRef = useRef(-1);
	const input = useRef<HTMLInputElement>(null);
	const showLoading = useDelayedPending(listing.status === "loading");

	const availableScopes = useMemo<readonly { id: QuickOpenScope; label: string }[]>(() => {
		const tabs: { id: QuickOpenScope; label: string }[] = [
			{ id: "all", label: "All" },
			{ id: "threads", label: "Threads" },
			{ id: "conversations", label: "Conversations" },
		];
		if (hasChatrooms) tabs.push({ id: "chatrooms", label: "Chatrooms" });
		if (hasFiles) tabs.push({ id: "files", label: "Files" });
		return tabs;
	}, [hasChatrooms, hasFiles]);

	const effectiveScope: QuickOpenScope = availableScopes.some((tab) => tab.id === scope) ? scope : "all";

	const hasQuery = deferredQuery.trim().length > 0;

	const matchedThreads = useMemo(() => {
		if (effectiveScope !== "all" && effectiveScope !== "threads") return [];
		const limit = effectiveScope === "threads" ? SHOWN : hasQuery ? 12 : 6;
		return rankByFields(
			deferredQuery,
			threads,
			(item) => item.label,
			(item) => [item.subtitle, item.nodeName].filter(Boolean).join(" "),
			limit,
		);
	}, [threads, effectiveScope, deferredQuery, hasQuery]);

	const matchedConversations = useMemo(() => {
		if (effectiveScope !== "all" && effectiveScope !== "conversations") return [];
		const limit = effectiveScope === "conversations" ? SHOWN : hasQuery ? 8 : 4;
		return rankByFields(
			deferredQuery,
			conversations,
			(item) => item.label,
			(item) => item.nodeName ?? "",
			limit,
		);
	}, [conversations, effectiveScope, deferredQuery, hasQuery]);

	const matchedChatrooms = useMemo(() => {
		if (!hasChatrooms || (effectiveScope !== "all" && effectiveScope !== "chatrooms")) return [];
		const limit = effectiveScope === "chatrooms" ? SHOWN : hasQuery ? 6 : 3;
		const cleanQuery = deferredQuery.trim().replace(/^#/, "");
		return rankByFields(
			cleanQuery,
			chatrooms,
			(item) => `#${item.name}`,
			(item) => [item.name, item.topic].filter(Boolean).join(" "),
			limit,
		);
	}, [hasChatrooms, chatrooms, effectiveScope, deferredQuery, hasQuery]);

	const includeOpenChatroomsRow = useMemo(() => {
		if (!onOpenChatrooms) return false;
		if (effectiveScope === "chatrooms") return true;
		if (effectiveScope !== "all" || !hasQuery) return false;
		return fuzzyScore(deferredQuery.trim(), "Open Chatrooms relay rooms direct messages") !== undefined;
	}, [onOpenChatrooms, effectiveScope, hasQuery, deferredQuery]);

	const matchedFiles = useMemo(() => {
		if (listing.status !== "ready" || (effectiveScope !== "all" && effectiveScope !== "files")) return [];
		const limit = effectiveScope === "files" ? SHOWN : hasQuery ? 25 : 15;
		return rankPaths(deferredQuery, listing.paths, limit);
	}, [listing, effectiveScope, deferredQuery, hasQuery]);

	const rows = useMemo<QuickOpenRow[]>(() => {
		const out: QuickOpenRow[] = [];
		for (const item of matchedThreads) out.push({ kind: "thread", item });
		for (const item of matchedConversations) out.push({ kind: "conversation", item });
		for (const item of matchedChatrooms) out.push({ kind: "chatroom", item });
		if (includeOpenChatroomsRow) out.push({ kind: "open-chatrooms" });
		if (listing.status === "ready") {
			for (const entry of matchedFiles) out.push({ kind: "file", path: entry.path, root: listing.root });
		}
		return out;
	}, [matchedThreads, matchedConversations, matchedChatrooms, includeOpenChatroomsRow, matchedFiles, listing]);

	const pickRow = (row: QuickOpenRow | undefined) => {
		if (!row) return;
		if (row.kind === "thread") {
			onPickThread?.(row.item.key);
			return;
		}
		if (row.kind === "conversation") {
			onPickConversation?.(row.item.key);
			return;
		}
		if (row.kind === "chatroom") {
			onPickChatroom?.(row.item.name);
			return;
		}
		if (row.kind === "open-chatrooms") {
			onOpenChatrooms?.();
			return;
		}
		onPick?.(joinPath(row.root, row.path));
	};

	const selectScope = (nextScope: QuickOpenScope) => {
		setScope(nextScope);
		highlightedIndexRef.current = -1;
		setHighlightedIndex(-1);
	};

	const cycleScope = (dir: 1 | -1) => {
		if (availableScopes.length <= 1) return;
		const idx = availableScopes.findIndex((tab) => tab.id === effectiveScope);
		const next = availableScopes[(idx + dir + availableScopes.length) % availableScopes.length]!;
		selectScope(next.id);
	};

	const root = listing.status === "ready" || listing.status === "failed" ? listing.root : undefined;
	const showSectionHeaders = effectiveScope === "all";
	const filesSectionLoading = (effectiveScope === "all" || effectiveScope === "files") && listing.status === "loading" && showLoading;
	const filesSectionFailed = (effectiveScope === "all" || effectiveScope === "files") && listing.status === "failed";

	const placeholder = hasFiles
		? hasChatrooms
			? "Search threads, conversations, chatrooms, and files…"
			: "Search threads, conversations, and files…"
		: hasChatrooms
			? "Search threads, conversations, and chatrooms…"
			: "Search threads and conversations…";

	const emptyMessage = (() => {
		if (rows.length > 0) return null;
		if (listing.status === "loading" && effectiveScope === "files") return null;
		if (hasQuery) return `No matches for “${deferredQuery.trim()}”.`;
		if (effectiveScope === "threads") return "No threads yet.";
		if (effectiveScope === "conversations") return "No conversations yet.";
		if (effectiveScope === "chatrooms") return "No chatrooms yet.";
		if (effectiveScope === "files") return listing.status === "ready" ? "No files here." : "No connected worktree.";
		return "No threads, conversations, or files yet.";
	})();

	const groupedRows = useMemo(() => {
		if (!showSectionHeaders) return null;
		const groupOf = (kind: QuickOpenRow["kind"]): "thread" | "conversation" | "chatroom" | "file" =>
			kind === "open-chatrooms" ? "chatroom" : kind;
		const groups: Array<{ kind: "thread" | "conversation" | "chatroom" | "file"; entries: Array<{ row: QuickOpenRow; index: number }> }> = [];
		for (const [index, row] of rows.entries()) {
			const groupKind = groupOf(row.kind);
			const prev = groups[groups.length - 1];
			if (prev && prev.kind === groupKind) {
				prev.entries.push({ row, index });
			} else {
				groups.push({ kind: groupKind, entries: [{ row, index }] });
			}
		}
		return groups;
	}, [rows, showSectionHeaders]);

	const sectionLabels: Record<"thread" | "conversation" | "chatroom" | "file", string> = {
		thread: "Threads",
		conversation: "Conversations",
		chatroom: "Chatrooms",
		file: root ? `Files · ${homePath(sanitize(root), home)}` : "Files",
	};

	const renderRow = (row: QuickOpenRow, index: number) => {
		const isDefaultHighlight = highlightedIndex < 0 && index === 0;
		const itemClassName = cx(
			"min-h-0 h-7 cursor-pointer rounded-[6px] px-2.5 py-0 text-[13px] transition-colors duration-[100ms] data-highlighted:bg-hover data-highlighted:text-ink",
			isDefaultHighlight ? "bg-hover text-ink" : "text-ink/90 hover:bg-hover/60",
		);

		if (row.kind === "thread") {
			return (
				<ComboboxItem
					key={quickOpenRowKey(row)}
					value={row}
					index={index}
					data-index={index}
					data-kind={row.kind}
					data-item-key={row.item.key}
					className={itemClassName}
				>
					<span className="flex w-3.5 shrink-0 items-center justify-center">
						<StatusGlyph mark={row.item.mark ?? "idle"} size={11} />
					</span>
					<span className="min-w-0 truncate font-medium">{row.item.label}</span>
					{row.item.subtitle && <span className="min-w-0 truncate text-[12px] text-muted">{row.item.subtitle}</span>}
					{row.item.nodeName && <span className="ml-auto shrink-0 text-[11px] text-subtle">{row.item.nodeName}</span>}
				</ComboboxItem>
			);
		}

		if (row.kind === "conversation") {
			return (
				<ComboboxItem
					key={quickOpenRowKey(row)}
					value={row}
					index={index}
					data-index={index}
					data-kind={row.kind}
					data-item-key={row.item.key}
					className={itemClassName}
				>
					<span className="flex w-3.5 shrink-0 items-center justify-center text-muted">
						{row.item.pinned ? <Pin size={12} {...ICON_PROPS} fill="currentColor" /> : <MessageSquare size={12.5} {...ICON_PROPS} />}
					</span>
					<span className="min-w-0 truncate font-medium">{row.item.label}</span>
					{row.item.nodeName && <span className="ml-auto shrink-0 text-[11px] text-subtle">{row.item.nodeName}</span>}
				</ComboboxItem>
			);
		}

		if (row.kind === "chatroom") {
			return (
				<ComboboxItem
					key={quickOpenRowKey(row)}
					value={row}
					index={index}
					data-index={index}
					data-kind={row.kind}
					data-room-name={row.item.name}
					className={itemClassName}
				>
					<span className="flex w-3.5 shrink-0 items-center justify-center text-muted">
						<Hash size={12} {...ICON_PROPS} />
					</span>
					<span className="min-w-0 truncate font-medium">{row.item.name}</span>
					{row.item.topic && <span className="min-w-0 truncate text-[12px] text-muted">{row.item.topic}</span>}
					<span className="ml-auto shrink-0 text-[11px] text-subtle tnum">
						{row.item.memberCount === 0 ? "0 members" : `${row.item.onlineCount}/${row.item.memberCount} online`}
					</span>
				</ComboboxItem>
			);
		}

		if (row.kind === "open-chatrooms") {
			return (
				<ComboboxItem
					key={quickOpenRowKey(row)}
					value={row}
					index={index}
					data-index={index}
					data-kind="open-chatrooms"
					className={itemClassName}
				>
					<span className="flex w-3.5 shrink-0 items-center justify-center text-muted">
						<MessagesSquare size={12} {...ICON_PROPS} />
					</span>
					<span className="min-w-0 truncate font-medium">Open Chatrooms</span>
					<span className="ml-auto shrink-0 text-[11px] text-subtle">Relay rooms &amp; DMs</span>
				</ComboboxItem>
			);
		}

		const slash = row.path.lastIndexOf("/");
		const name = sanitize(row.path.slice(slash + 1));
		const dir = slash > 0 ? sanitize(row.path.slice(0, slash)) : "";
		return (
			<ComboboxItem
				key={quickOpenRowKey(row)}
				value={row}
				index={index}
				data-index={index}
				data-kind={row.kind}
				data-path={row.path}
				className={itemClassName}
			>
				<span className="flex w-3.5 shrink-0 items-center justify-center text-subtle">
					<File size={12.5} {...ICON_PROPS} />
				</span>
				<span className="shrink-0 font-medium">{name}</span>
				{dir && <span className="min-w-0 truncate text-[12px] text-muted">{dir}</span>}
			</ComboboxItem>
		);
	};

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				aria-label="Quick search"
				initialFocus={input}
				className="top-[12vh] flex max-h-[70vh] max-w-[600px] translate-y-0 flex-col overflow-hidden p-0"
				data-quick-open=""
			>
				<Combobox<QuickOpenRow>
					inline
					open
					autoHighlight
					loopFocus={false}
					items={rows}
					filter={null}
					value={null}
					inputValue={query}
					onInputValueChange={(next) => setQuery(next)}
					itemToStringLabel={quickOpenRowLabel}
					itemToStringValue={quickOpenRowKey}
					isItemEqualToValue={(a, b) => quickOpenRowKey(a) === quickOpenRowKey(b)}
					onItemHighlighted={(_, details) => {
						highlightedIndexRef.current = details.index;
						setHighlightedIndex(details.index);
					}}
					onValueChange={(next) => {
						if (next) pickRow(next);
					}}
				>
					<div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3">
						<Search size={14} {...ICON_PROPS} className="shrink-0 text-subtle" />
						<ComboboxInput
							ref={input}
							className="h-full min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 text-[14px] text-ink outline-none placeholder:text-subtle focus-visible:border-transparent"
							placeholder={placeholder}
							aria-label="Search threads, conversations, and files"
							onChange={(event) => {
								const native = event.nativeEvent as Event & { inputType?: string };
								if (!native.isTrusted && native.inputType === undefined) {
									Object.defineProperty(native, "inputType", { value: "insertText", configurable: true });
								}
							}}
							onKeyDown={(event) => {
								if (event.key === "Escape") {
									event.preventDefault();
									onClose();
								} else if (event.key === "Tab" && availableScopes.length > 1) {
									event.preventDefault();
									cycleScope(event.shiftKey ? -1 : 1);
								} else if (event.ctrlKey && (event.key === "n" || event.key === "p")) {
									event.preventDefault();
									event.currentTarget.dispatchEvent(
										new KeyboardEvent("keydown", {
											key: event.key === "n" ? "ArrowDown" : "ArrowUp",
											bubbles: true,
											cancelable: true,
										}),
									);
								} else if (event.key === "Enter" && highlightedIndexRef.current < 0 && rows[0]) {
									event.preventDefault();
									event.preventBaseUIHandler();
									pickRow(rows[0]);
								}
							}}
							data-quick-open-input=""
						/>
						<span className="shrink-0 font-mono text-[11px] text-subtle select-none">Esc</span>
					</div>

					{availableScopes.length > 1 && (
						<Tabs
							value={effectiveScope}
							onValueChange={(next) => {
								selectScope(next as QuickOpenScope);
								input.current?.focus();
							}}
						>
							<TabsList
								variant="pill"
								aria-label="Search scope"
								data-quick-open-scopes=""
								className="gap-1 border-b border-line px-2.5 py-1.5"
							>
								{availableScopes.map((tab) => (
									<TabsTab key={tab.id} value={tab.id} data-quick-open-scope={tab.id} className="h-6 px-2 text-[12px] font-medium">
										{tab.label}
									</TabsTab>
								))}
							</TabsList>
						</Tabs>
					)}

					{filesSectionLoading && (
						<p className="shrink-0 px-3 py-2 text-[12px] text-muted" role="status">
							Listing files…
						</p>
					)}
					{filesSectionFailed && listing.status === "failed" && (
						<p className="shrink-0 px-3 py-2 text-[12px] text-red">{listing.message}</p>
					)}
					{emptyMessage && <p className="px-3 py-3 text-[13px] text-muted">{emptyMessage}</p>}

					<ComboboxList key={effectiveScope} className="min-h-0 overflow-y-auto p-1.5" data-quick-open-results={rows.length}>
						{groupedRows
							? groupedRows.map((group, groupIdx) => (
									<ComboboxGroup key={group.kind}>
										<ComboboxGroupLabel
											data-quick-open-section={group.kind}
											className={cx(
												"px-2.5 pb-1 text-[11px] font-medium tracking-[0.02em] text-subtle select-none",
												groupIdx > 0 ? "pt-2.5" : "pt-1",
											)}
										>
											{sectionLabels[group.kind]}
										</ComboboxGroupLabel>
										{group.entries.map(({ row, index }) => renderRow(row, index))}
									</ComboboxGroup>
								))
							: rows.map((row, index) => renderRow(row, index))}
					</ComboboxList>
				</Combobox>

				{listing.status === "ready" && listing.truncated && (effectiveScope === "all" || effectiveScope === "files") && (
					<p className="shrink-0 border-t border-line px-3 py-1.5 text-[12px] text-muted">
						Only the first {listing.paths.length.toLocaleString("en")} files are searched.
					</p>
				)}
			</DialogContent>
		</Dialog>
	);
}
