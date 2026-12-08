import { File, MessageSquare, Pin, Search } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { UI_ICON_STROKE } from "../components/icons";
import { cx } from "../components/ui";
import { Dialog, DialogContent } from "../components/ui-shadcn/dialog";
import { NodeRequestError } from "./channel";
import { homePath, paneCwd } from "./client";
import { sanitize, type TerminalInfo } from "./contract";
import { type FileListCache, sharedFileListCache } from "./file-list-cache";
import { joinPath, type NodeFiles } from "./files";
import { fuzzyScore, rankPaths } from "./fuzzy";
import { rootFor } from "./tree";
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

type Listing =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "ready"; root: string; paths: readonly string[]; truncated: boolean }
	| { status: "failed"; root?: string; message: string };

type QuickOpenScope = "all" | "threads" | "conversations" | "files";

type QuickOpenRow =
	| { kind: "thread"; item: QuickOpenThreadItem }
	| { kind: "conversation"; item: QuickOpenConversationItem }
	| { kind: "file"; path: string; root: string };

const SHOWN = 50;
const ICON_PROPS = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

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
		const best =
			primaryScore !== undefined
				? Math.max(primaryScore + 2, combinedScore ?? -Infinity)
				: combinedScore;
		if (best !== undefined && Number.isFinite(best)) {
			scored.push({ item, score: best, order });
		}
	}
	scored.sort((a, b) => b.score - a.score || a.order - b.order);
	return scored.slice(0, limit).map((entry) => entry.item);
}

/**
 * Unified Quick Switcher (and backwards-compatible file Quick Open when called with `files` only):
 * fuzzy-searches Agent threads, Conversations, and worktree files in a single keyboard-first dialog.
 * Backed by the shared SWR `FileListCache` so warm openings render at 0ms while revalidating silently.
 */
export function QuickOpen({
	files,
	terminal,
	root: place,
	roots = [],
	home,
	cache = sharedFileListCache,
	threads,
	conversations,
	onPick,
	onPickThread,
	onPickConversation,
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
	/** Agent threads across connected nodes (enables unified switcher mode). */
	threads?: readonly QuickOpenThreadItem[];
	/** Repo-less conversations across connected nodes (enables unified switcher mode). */
	conversations?: readonly QuickOpenConversationItem[];
	onPick?: (path: string) => void;
	onPickThread?: (key: string) => void;
	onPickConversation?: (key: string) => void;
	onClose: () => void;
}) {
	const unified = threads !== undefined || conversations !== undefined;
	const hasFiles = Boolean(files && onPick);

	const [listing, setListing] = useState<Listing>(() => {
		if (!files) return { status: "idle" };
		const knownRoot = place ?? (!terminal ? rootFor(roots.map((path) => ({ path })), undefined, home) : undefined);
		if (knownRoot) {
			const cached = cache.peek(files, knownRoot, { home });
			if (cached) {
				return { status: "ready", root: cached.root, paths: cached.paths, truncated: cached.truncated };
			}
		}
		return { status: "loading" };
	});
	const [scope, setScope] = useState<QuickOpenScope>("all");
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState(0);
	const input = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLUListElement>(null);
	const listId = useId();
	const showLoading = useDelayedPending(listing.status === "loading");

	const availableScopes = useMemo<readonly { id: QuickOpenScope; label: string }[]>(() => {
		if (!unified) return [];
		const tabs: { id: QuickOpenScope; label: string }[] = [{ id: "all", label: "All" }];
		if (threads !== undefined) tabs.push({ id: "threads", label: "Threads" });
		if (conversations !== undefined) tabs.push({ id: "conversations", label: "Conversations" });
		if (hasFiles) tabs.push({ id: "files", label: "Files" });
		return tabs;
	}, [unified, threads, conversations, hasFiles]);

	const effectiveScope: QuickOpenScope =
		!unified ? "files" : availableScopes.some((tab) => tab.id === scope) ? scope : "all";

	useEffect(() => {
		if (!files) {
			setListing({ status: "idle" });
			return;
		}
		let current = true;
		void (async () => {
			let root: string | undefined;
			let hadWarmHit = false;
			try {
				if (place) root = place;
				else {
					const cwd = terminal ? await paneCwd((type, params) => files.request(type, params), terminal) : undefined;
					root = rootFor(roots.map((path) => ({ path })), cwd, home);
				}
				const warm = cache.peek(files, root, { home });
				if (warm && current) {
					hadWarmHit = true;
					setListing({ status: "ready", root: warm.root, paths: warm.paths, truncated: warm.truncated });
				}
				const listed = await cache.get(files, root, {
					home,
					onUpdate: (fresh) => {
						if (current) {
							setListing({ status: "ready", root: fresh.root, paths: fresh.paths, truncated: fresh.truncated });
						}
					},
				});
				if (current) {
					setListing({ status: "ready", root: listed.root, paths: listed.paths, truncated: listed.truncated });
				}
			} catch (error) {
				if (!current || hadWarmHit) return;
				const message =
					error instanceof NodeRequestError && error.code === "unsupported"
						? "This pika-node has no fs.list; update it to use quick open."
						: error instanceof NodeRequestError
							? `${error.code}: ${error.message}`
							: error instanceof Error
								? error.message
								: String(error);
				setListing({ status: "failed", ...(root ? { root } : {}), message });
			}
		})();
		return () => {
			current = false;
		};
		// Listed once per opening: the pane's later status changes do not list again.
	}, [cache, files, home]);

	const hasQuery = query.trim().length > 0;

	const matchedThreads = useMemo(() => {
		if (!unified || !threads || (effectiveScope !== "all" && effectiveScope !== "threads")) return [];
		const limit = effectiveScope === "threads" ? SHOWN : hasQuery ? 12 : 6;
		return rankByFields(
			query,
			threads,
			(item) => item.label,
			(item) => [item.subtitle, item.nodeName].filter(Boolean).join(" "),
			limit,
		);
	}, [unified, threads, effectiveScope, query, hasQuery]);

	const matchedConversations = useMemo(() => {
		if (!unified || !conversations || (effectiveScope !== "all" && effectiveScope !== "conversations")) return [];
		const limit = effectiveScope === "conversations" ? SHOWN : hasQuery ? 8 : 4;
		return rankByFields(
			query,
			conversations,
			(item) => item.label,
			(item) => item.nodeName ?? "",
			limit,
		);
	}, [unified, conversations, effectiveScope, query, hasQuery]);

	const matchedFiles = useMemo(() => {
		if (listing.status !== "ready" || (unified && effectiveScope !== "all" && effectiveScope !== "files")) return [];
		const limit = !unified || effectiveScope === "files" ? SHOWN : hasQuery ? 25 : 15;
		return rankPaths(query, listing.paths, limit);
	}, [listing, unified, effectiveScope, query, hasQuery]);

	const rows = useMemo<QuickOpenRow[]>(() => {
		const out: QuickOpenRow[] = [];
		for (const item of matchedThreads) out.push({ kind: "thread", item });
		for (const item of matchedConversations) out.push({ kind: "conversation", item });
		if (listing.status === "ready") {
			for (const entry of matchedFiles) out.push({ kind: "file", path: entry.path, root: listing.root });
		}
		return out;
	}, [matchedThreads, matchedConversations, matchedFiles, listing]);

	const active = Math.min(selected, Math.max(0, rows.length - 1));

	useEffect(() => {
		list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
	}, [active]);

	const pick = (index: number) => {
		const row = rows[index];
		if (!row) return;
		if (row.kind === "thread") {
			onPickThread?.(row.item.key);
			return;
		}
		if (row.kind === "conversation") {
			onPickConversation?.(row.item.key);
			return;
		}
		onPick?.(joinPath(row.root, row.path));
	};

	const cycleScope = (dir: 1 | -1) => {
		if (availableScopes.length <= 1) return;
		const idx = availableScopes.findIndex((tab) => tab.id === effectiveScope);
		const next = availableScopes[(idx + dir + availableScopes.length) % availableScopes.length]!;
		setScope(next.id);
		setSelected(0);
	};

	const root = listing.status === "ready" || listing.status === "failed" ? listing.root : undefined;
	const showSectionHeaders = unified && effectiveScope === "all";
	const fileLoadingOnly = !unified && listing.status === "loading" && showLoading;
	const filesSectionLoading = unified && (effectiveScope === "all" || effectiveScope === "files") && listing.status === "loading" && showLoading;
	const filesSectionFailed = (effectiveScope === "all" || effectiveScope === "files") && listing.status === "failed";

	const placeholder = unified
		? hasFiles
			? "Search threads, conversations, and files…"
			: "Search threads and conversations…"
		: root
			? `Open a file in ${homePath(sanitize(root), home)}`
			: "Open a file";

	const emptyMessage = (() => {
		if (rows.length > 0) return null;
		if (!unified) {
			if (listing.status !== "ready") return null;
			return listing.paths.length ? "No file matches." : "No files here.";
		}
		if (listing.status === "loading" && effectiveScope === "files") return null;
		if (hasQuery) return `No matches for “${query.trim()}”.`;
		if (effectiveScope === "threads") return "No threads yet.";
		if (effectiveScope === "conversations") return "No conversations yet.";
		if (effectiveScope === "files") return listing.status === "ready" ? "No files here." : "No connected worktree.";
		return "No threads, conversations, or files yet.";
	})();

	const renderRow = (row: QuickOpenRow, index: number) => {
		const isSelected = index === active;
		const baseProps = {
			id: `${listId}-${index}`,
			role: "option" as const,
			"aria-selected": isSelected,
			"data-index": index,
			"data-kind": row.kind,
			className: cx(
				"flex h-7 cursor-pointer items-center gap-2 rounded-[6px] px-2.5 text-[13px] transition-colors duration-[100ms]",
				isSelected ? "bg-hover text-ink" : "text-ink/90 hover:bg-hover/60",
			),
			onMouseMove: () => index !== active && setSelected(index),
			onClick: () => pick(index),
		};

		if (row.kind === "thread") {
			return (
				<li key={`thread:${row.item.key}`} {...baseProps} data-item-key={row.item.key}>
					<span className="flex w-3.5 shrink-0 items-center justify-center">
						<StatusGlyph mark={row.item.mark ?? "idle"} size={11} />
					</span>
					<span className="min-w-0 truncate font-medium">{row.item.label}</span>
					{row.item.subtitle && <span className="min-w-0 truncate text-[12px] text-muted">{row.item.subtitle}</span>}
					{row.item.nodeName && <span className="ml-auto shrink-0 text-[11px] text-subtle">{row.item.nodeName}</span>}
				</li>
			);
		}

		if (row.kind === "conversation") {
			return (
				<li key={`conversation:${row.item.key}`} {...baseProps} data-item-key={row.item.key}>
					<span className="flex w-3.5 shrink-0 items-center justify-center text-muted">
						{row.item.pinned ? (
							<Pin size={12} {...ICON_PROPS} fill="currentColor" />
						) : (
							<MessageSquare size={12.5} {...ICON_PROPS} />
						)}
					</span>
					<span className="min-w-0 truncate font-medium">{row.item.label}</span>
					{row.item.nodeName && <span className="ml-auto shrink-0 text-[11px] text-subtle">{row.item.nodeName}</span>}
				</li>
			);
		}

		const slash = row.path.lastIndexOf("/");
		const name = sanitize(row.path.slice(slash + 1));
		const dir = slash > 0 ? sanitize(row.path.slice(0, slash)) : "";
		return (
			<li key={`file:${row.path}`} {...baseProps} data-path={row.path}>
				{unified && (
					<span className="flex w-3.5 shrink-0 items-center justify-center text-subtle">
						<File size={12.5} {...ICON_PROPS} />
					</span>
				)}
				<span className="shrink-0 font-medium">{name}</span>
				{dir && <span className="min-w-0 truncate text-[12px] text-muted">{dir}</span>}
			</li>
		);
	};

	const renderListContent = () => {
		if (!showSectionHeaders) {
			return rows.map((row, index) => renderRow(row, index));
		}
		const elements: ReactNode[] = [];
		let lastKind: QuickOpenRow["kind"] | null = null;
		const labels: Record<QuickOpenRow["kind"], string> = {
			thread: "Threads",
			conversation: "Conversations",
			file: root ? `Files · ${homePath(sanitize(root), home)}` : "Files",
		};
		for (const [index, row] of rows.entries()) {
			if (row.kind !== lastKind) {
				elements.push(
					<li
						key={`section:${row.kind}`}
						role="presentation"
						className={cx(
							"px-2.5 pb-1 text-[11px] font-medium tracking-[0.02em] text-subtle select-none",
							lastKind ? "pt-2.5" : "pt-1",
						)}
						data-quick-open-section={row.kind}
					>
						{labels[row.kind]}
					</li>,
				);
				lastKind = row.kind;
			}
			elements.push(renderRow(row, index));
		}
		return elements;
	};

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				aria-label={unified ? "Quick search" : "Open a file"}
				initialFocus={input}
				className="top-[12vh] flex max-h-[70vh] max-w-[600px] translate-y-0 flex-col overflow-hidden p-0"
				data-quick-open=""
			>
				<div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3">
					<Search size={14} {...ICON_PROPS} className="shrink-0 text-subtle" />
					<input
						ref={input}
						className="h-full min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-subtle"
						placeholder={placeholder}
						aria-label={unified ? "Search threads, conversations, and files" : "File name"}
						role="combobox"
						aria-expanded="true"
						aria-controls={listId}
						aria-activedescendant={rows.length ? `${listId}-${active}` : undefined}
						value={query}
						onChange={(event) => {
							setQuery(event.target.value);
							setSelected(0);
						}}
						onKeyDown={(event) => {
							if (event.key === "Escape") {
								event.preventDefault();
								onClose();
							} else if (event.key === "Tab" && availableScopes.length > 1) {
								event.preventDefault();
								cycleScope(event.shiftKey ? -1 : 1);
							} else if (event.key === "ArrowDown" || (event.ctrlKey && event.key === "n")) {
								event.preventDefault();
								setSelected(Math.min(active + 1, Math.max(0, rows.length - 1)));
							} else if (event.key === "ArrowUp" || (event.ctrlKey && event.key === "p")) {
								event.preventDefault();
								setSelected(Math.max(active - 1, 0));
							} else if (event.key === "Enter") {
								event.preventDefault();
								pick(active);
							}
						}}
						data-quick-open-input=""
					/>
					<span className="shrink-0 font-mono text-[11px] text-subtle select-none">Esc</span>
				</div>

				{availableScopes.length > 1 && (
					<div
						role="tablist"
						aria-label="Search scope"
						data-quick-open-scopes=""
						className="flex shrink-0 items-center gap-1 border-b border-line px-2.5 py-1.5"
					>
						{availableScopes.map((tab) => {
							const isActive = effectiveScope === tab.id;
							return (
								<button
									key={tab.id}
									type="button"
									role="tab"
									aria-selected={isActive}
									data-quick-open-scope={tab.id}
									onClick={() => {
										setScope(tab.id);
										setSelected(0);
										input.current?.focus();
									}}
									className={cx(
										"inline-flex h-6 items-center rounded-[6px] px-2 text-[12px] font-medium transition-colors duration-[100ms] outline-none focus-visible:outline-2 focus-visible:outline-accent",
										isActive ? "bg-hover text-ink" : "text-muted hover:bg-hover/60 hover:text-ink",
									)}
								>
									{tab.label}
								</button>
							);
						})}
					</div>
				)}

				{(fileLoadingOnly || filesSectionLoading) && (
					<p className="shrink-0 px-3 py-2 text-[12px] text-muted" role="status">
						Listing files…
					</p>
				)}
				{filesSectionFailed && listing.status === "failed" && (
					<p className="shrink-0 px-3 py-2 text-[12px] text-red">{listing.message}</p>
				)}
				{emptyMessage && <p className="px-3 py-3 text-[13px] text-muted">{emptyMessage}</p>}

				<ul
					ref={list}
					id={listId}
					role="listbox"
					className="min-h-0 overflow-y-auto p-1.5"
					data-quick-open-results={rows.length}
				>
					{renderListContent()}
				</ul>

				{listing.status === "ready" &&
					listing.truncated &&
					(!unified || effectiveScope === "all" || effectiveScope === "files") && (
						<p className="shrink-0 border-t border-line px-3 py-1.5 text-[12px] text-muted">
							Only the first {listing.paths.length.toLocaleString("en")} files are searched.
						</p>
					)}
			</DialogContent>
		</Dialog>
	);
}
