import { AlertTriangle, Download, Ellipsis, Pin, RefreshCw, SquarePen } from "lucide-react";
import { useMemo, useRef, useState, type MutableRefObject } from "react";
import { CloudDeleteConfirmDialog } from "../../cloud/CloudDeleteConfirmDialog";
import { CloudStatusDot } from "../../cloud/CloudStatusDot";
import { type CloudDeleteOptions, cloudConversationTitle } from "../../cloud/useCloudConversations";
import { UI_ICON_STROKE } from "../../components/icons";
import { cx } from "../../components/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../components/ui-shadcn/dropdown-menu";
import type { CloudConversationSummary, CloudLocalBackupVerificationResult, CloudVerifiedExportReceipt } from "../../lib/cloud";
import { isMenuKey, menuAtPointer, menuBelow, useMenu, type MenuAnchor, type MenuEntry } from "../chrome/Menu";
import { tip } from "../chrome/Tooltips";
import type { PageCommands } from "../keys";
import { shortAgo } from "./inbox";
import { SidebarSearch } from "./SidebarSearch";
import { HOVER_ACTIONS_CLASS, SidebarHeader, useSidebarSearch } from "./sidebarShared";
import { WorkingRing } from "./status";

export interface ConversationsSidebarProps {
	darwinDesktop?: boolean;
	cloudEnabled: boolean;
	cloudDrainMode?: boolean;
	cloudAcceptNew?: boolean;
	conversations: readonly CloudConversationSummary[];
	loading?: boolean;
	listError?: unknown;
	onRetryList?: () => void;
	showArchived?: boolean;
	onToggleArchived?: (archived: boolean) => void;
	hasMore?: boolean;
	loadingMore?: boolean;
	onLoadMore?: () => void;
	hasVerifiedExport?: (conv: CloudConversationSummary) => boolean;
	verifiedExports?: Readonly<Record<string, CloudVerifiedExportReceipt>>;
	onVerifyBackupFile?: (
		conv: CloudConversationSummary,
		file: File,
	) => Promise<CloudLocalBackupVerificationResult>;
	selectedId?: string;
	isDraft?: boolean;
	onSelect: (id: string) => void;
	onNewConversation: () => void;
	onTogglePin?: (conv: CloudConversationSummary) => void;
	onArchive?: (conv: CloudConversationSummary) => void;
	onUnarchive?: (conv: CloudConversationSummary) => void;
	onDelete?: (conv: CloudConversationSummary, options?: CloudDeleteOptions) => void;
	onRepairArchive?: (conv: CloudConversationSummary) => void;
	onExport?: (conv: CloudConversationSummary) => void;
	onCollapse?: () => void;
	commands?: MutableRefObject<PageCommands>;
}

/** Unified Cloud-only Conversations sidebar (Graphite Flat Compact — no local/cloud split). */
export function ConversationsSidebar({
	darwinDesktop = false,
	cloudEnabled,
	cloudDrainMode = false,
	cloudAcceptNew = true,
	conversations,
	loading = false,
	listError = null,
	onRetryList,
	showArchived = false,
	onToggleArchived,
	hasMore = false,
	loadingMore = false,
	onLoadMore,
	hasVerifiedExport,
	verifiedExports,
	onVerifyBackupFile,
	selectedId,
	isDraft = false,
	onSelect,
	onNewConversation,
	onTogglePin,
	onArchive,
	onUnarchive,
	onDelete,
	onRepairArchive,
	onExport,
	onCollapse,
	commands,
}: ConversationsSidebarProps) {
	const { query, setQuery, open: searchOpen, setOpen: setSearchOpen, inputRef: searchField } = useSidebarSearch(commands);
	const listRef = useRef<HTMLDivElement>(null);
	const rowMenu = useMenu();
	const [pendingDelete, setPendingDelete] = useState<CloudConversationSummary | null>(null);
	const now = Date.now();
	const canCreate = cloudEnabled && !cloudDrainMode && cloudAcceptNew;

	const needle = query.trim().toLowerCase();
	const filtered = useMemo(
		() =>
			cloudEnabled
				? needle
					? conversations.filter(
							(conv) =>
								cloudConversationTitle(conv).toLowerCase().includes(needle) ||
								conv.id.toLowerCase().includes(needle),
						)
					: conversations
				: [],
		[cloudEnabled, conversations, needle],
	);
	const pinned = useMemo(() => (showArchived ? [] : filtered.filter((conv) => conv.pinned)), [filtered, showArchived]);
	const recents = useMemo(() => (showArchived ? filtered : filtered.filter((conv) => !conv.pinned)), [filtered, showArchived]);

	const openRowContextMenu = (conv: CloudConversationSummary, anchor: MenuAnchor) => {
		const isSealed = conv.lifecycleState === "sealed";
		const isDesynced = conv.archiveState === "desynced" && !isSealed;
		const deleteDisabled = (isSealed || cloudDrainMode) && !(isSealed && hasVerifiedExport?.(conv));
		const items: MenuEntry[] = [
			{ id: "open", label: "Open", icon: "sparkle", run: () => onSelect(conv.id) },
			...(onTogglePin ? [{ id: "pin", label: conv.pinned ? "Unpin" : "Pin", icon: "pin" as const, run: () => onTogglePin(conv) }] : []),
			...(isDesynced && onRepairArchive ? [{ id: "repair", label: "Repair archive", icon: "sparkle" as const, run: () => onRepairArchive(conv) }] : []),
			...(onExport ? [{ id: "export", label: "Export NDJSON", icon: "copy" as const, run: () => onExport(conv) }] : []),
			...((!isSealed && !cloudDrainMode && ((!conv.archived && onArchive) || (conv.archived && onUnarchive))) || onDelete
				? ["separator" as const]
				: []),
			...(!isSealed && !cloudDrainMode && !conv.archived && onArchive
				? [{ id: "archive", label: "Archive", icon: "fold" as const, run: () => onArchive(conv) }]
				: []),
			...(!isSealed && !cloudDrainMode && conv.archived && onUnarchive
				? [{ id: "unarchive", label: "Unarchive", icon: "fold" as const, run: () => onUnarchive(conv) }]
				: []),
			...(onDelete && !deleteDisabled
				? [{ id: "delete", label: "Delete…", icon: "trash" as const, danger: true, run: () => setPendingDelete(conv) }]
				: []),
		];
		rowMenu.open({
			anchor,
			items,
			label: cloudConversationTitle(conv),
			attrs: { "data-conversation-context-menu": conv.id },
		});
	};

	const renderRow = (conv: CloudConversationSummary) => {
		const active = !isDraft && conv.id === selectedId;
		const title = cloudConversationTitle(conv);
		const isSealed = conv.lifecycleState === "sealed";
		const isDesynced = conv.archiveState === "desynced" && !isSealed;
		const ts = conv.updatedAt ?? conv.createdAt;
		return (
			<li
				key={conv.id}
				className="group relative"
				data-conversation-item={conv.id}
				data-cloud-conversation-item={conv.id}
				onContextMenu={(event) => {
					event.preventDefault();
					event.stopPropagation();
					openRowContextMenu(conv, menuAtPointer(event).anchor);
				}}
			>
				<button
					type="button"
					aria-current={active ? "true" : undefined}
					data-active={active ? "true" : undefined}
					data-conversation-row={conv.id}
					data-cloud-conversation-row={conv.id}
					onClick={() => onSelect(conv.id)}
					onKeyDown={(event) => {
						if (!isMenuKey(event)) return;
						event.preventDefault();
						event.stopPropagation();
						openRowContextMenu(conv, menuBelow(event.currentTarget).anchor);
					}}
					className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 pr-8 text-left ws-nav-row"
				>
					<CloudStatusDot status={conv.status} lifecycleState={conv.lifecycleState} size={11} />
					<span className={cx("min-w-0 flex-1 truncate text-[13px]", active ? "font-medium text-ink" : "text-muted group-hover:text-ink")}>
						{title}
					</span>
					{isDesynced && (
						<span
							data-cloud-row-desync={conv.id}
							{...tip("Archive mirror desynced — click menu to repair")}
							className="inline-flex shrink-0 items-center gap-0.5 rounded-[4px] bg-yellow-soft px-1 py-px text-[11px] font-medium text-yellow group-focus-within:hidden group-hover:hidden"
						>
							<AlertTriangle size={10} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
							<span>Desynced</span>
						</span>
					)}
					{isSealed && (
						<span
							data-cloud-row-sealed={conv.id}
							className="shrink-0 rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-px text-[11px] text-subtle group-focus-within:hidden group-hover:hidden"
						>
							Sealed
						</span>
					)}
					{ts !== undefined && (
						<span className="shrink-0 text-[11px] text-subtle tnum group-focus-within:hidden group-hover:hidden">{shortAgo(ts, now)}</span>
					)}
				</button>
				{(onTogglePin || onRepairArchive || onExport || onArchive || onUnarchive || onDelete) && (
					<div className={cx("absolute inset-y-0 right-1.5", HOVER_ACTIONS_CLASS)}>
						<DropdownMenu modal={false}>
							<DropdownMenuTrigger
								type="button"
								aria-label={`Actions for ${title}`}
								data-conversation-row-menu={conv.id}
								data-cloud-row-menu={conv.id}
								className="flex size-[22px] items-center justify-center rounded-[4px] ws-ghost"
							>
								<Ellipsis size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
							</DropdownMenuTrigger>
							<DropdownMenuContent side="bottom" align="end" sideOffset={4} className="min-w-[164px]">
								{onTogglePin && (
									<DropdownMenuItem onClick={() => onTogglePin(conv)}>{conv.pinned ? "Unpin" : "Pin"}</DropdownMenuItem>
								)}
								{isDesynced && onRepairArchive && (
									<DropdownMenuItem onClick={() => onRepairArchive(conv)} data-cloud-row-repair={conv.id}>
										<RefreshCw size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="mr-1.5 inline" />
										Repair archive
									</DropdownMenuItem>
								)}
								{onExport && (
									<DropdownMenuItem onClick={() => onExport(conv)} data-cloud-row-export={conv.id}>
										<Download size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="mr-1.5 inline" />
										Export NDJSON
									</DropdownMenuItem>
								)}
								{!isSealed && !cloudDrainMode && !conv.archived && onArchive && (
									<DropdownMenuItem onClick={() => onArchive(conv)}>Archive</DropdownMenuItem>
								)}
								{!isSealed && !cloudDrainMode && conv.archived && onUnarchive && (
									<DropdownMenuItem onClick={() => onUnarchive(conv)}>Unarchive</DropdownMenuItem>
								)}
								{onDelete && (
									<>
										<DropdownMenuSeparator />
										<DropdownMenuItem
											variant="destructive"
											disabled={(isSealed || cloudDrainMode) && !(isSealed && hasVerifiedExport?.(conv))}
											onClick={() => setPendingDelete(conv)}
											data-cloud-row-delete={conv.id}
										>
											Delete…
										</DropdownMenuItem>
									</>
								)}
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				)}
			</li>
		);
	};

	const archivedToggle = onToggleArchived ? (
		<button
			type="button"
			aria-pressed={showArchived}
			onClick={() => onToggleArchived(!showArchived)}
			data-cloud-archived-toggle=""
			{...tip(showArchived ? "Show active conversations" : "Show archived conversations")}
			className={cx(
				"inline-flex h-5 items-center rounded-[4px] px-1.5 text-[11px] transition-colors",
				showArchived
					? "bg-[var(--ws-active,var(--color-soft))] font-medium text-ink"
					: "text-subtle hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink",
			)}
		>
			Archived
		</button>
	) : null;

	const livePendingDelete = pendingDelete
		? (conversations.find((c) => c.id === pendingDelete.id) ?? pendingDelete)
		: null;

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-conversations-sidebar="">
			<SidebarHeader
				darwinDesktop={darwinDesktop}
				headerAttr="data-conversations-header"
				left={<h2 className="truncate text-[14px] font-semibold tracking-[-0.015em] text-ink">Conversations</h2>}
				onCollapse={onCollapse}
			/>

			<SidebarSearch
				inputRef={searchField}
				open={searchOpen}
				value={query}
				onChange={setQuery}
				onClose={() => setSearchOpen(false)}
				onArrowDown={() => listRef.current?.querySelector<HTMLElement>("[data-conversation-row]")?.focus()}
				placeholder="Filter conversations…"
				ariaLabel="Search conversations"
				inputAttrs={{ "data-conversations-search": "", "data-rail-filter": "" }}
			/>

			<div className="shrink-0 space-y-1.5 px-2 pb-2">
				<button
					type="button"
					disabled={!canCreate}
					onClick={onNewConversation}
					data-new-conversation=""
					data-new-cloud-conversation=""
					className="group flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[13px] font-medium text-ink transition-colors duration-[120ms] ws-nav-row disabled:cursor-not-allowed disabled:opacity-45"
				>
					<SquarePen size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink" aria-hidden="true" />
					<span className="min-w-0 flex-1 truncate">New Conversation</span>
				</button>

				{cloudEnabled && cloudDrainMode && (
					<p role="status" className="px-2 text-[11px] font-medium text-yellow">
						Drain mode — read-only
					</p>
				)}
			</div>

			<div
				ref={listRef}
				className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pb-3"
				data-conversations-list=""
				onContextMenu={(event) => {
					if (!canCreate) return;
					event.preventDefault();
					rowMenu.open({
						...menuAtPointer(event),
						items: [{ id: "new-conversation", label: "New Conversation", icon: "sparkle", run: onNewConversation }],
						label: "Conversations",
						attrs: { "data-conversations-bg-menu": "" },
					});
				}}
			>
				{!cloudEnabled ? (
					<p className="px-2 py-2 text-[12px] text-subtle" data-conversations-unavailable="">
						Cloud Conversations are not enabled on this server.
					</p>
				) : listError ? (
					<div className="space-y-1.5 px-2 py-2" role="alert" data-cloud-conversations-error="">
						<p className="text-[12px] text-red">
							{listError instanceof Error && listError.message
								? `Failed to load conversations: ${listError.message}`
								: "Failed to load conversations."}
						</p>
						{onRetryList && (
							<button
								type="button"
								onClick={onRetryList}
								data-cloud-conversations-retry=""
								className="inline-flex h-[24px] items-center gap-1 rounded-[4px] border border-[var(--ws-line,var(--color-line))] px-2 text-[12px] font-medium text-ink transition-colors hover:bg-[var(--ws-hover,var(--color-hover))]"
							>
								<RefreshCw size={11} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
								<span>Retry</span>
							</button>
						)}
					</div>
				) : loading ? (
					<div
						className="flex items-center gap-1.5 px-2 py-2 text-[12px] text-subtle"
						role="status"
						data-cloud-conversations-loading=""
					>
						<WorkingRing size={11} />
						<span>Loading conversations…</span>
					</div>
				) : (
					<>
						{pinned.length > 0 && (
							<section aria-label="Pinned conversations" data-conversations-section="pinned" className="overflow-hidden ws-card">
								<div className="flex h-7 items-center gap-1.5 px-2 text-[11px] font-medium text-subtle">
									<Pin size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth fill="currentColor" aria-hidden="true" />
									<span className="flex-1">Pinned</span>
									<span className="tnum">{pinned.length}</span>
								</div>
								<ul className="space-y-0.5 p-1">{pinned.map(renderRow)}</ul>
							</section>
						)}

						<section
							aria-label={showArchived ? "Archived conversations" : "Recent conversations"}
							data-conversations-section={showArchived ? "archived" : "recents"}
							className="overflow-hidden ws-card"
						>
							<div className="flex h-7 items-center gap-1.5 px-2 text-[11px] font-medium text-subtle">
								<span className="flex-1">{showArchived ? "Archived" : "Recents"}</span>
								{archivedToggle}
								<span className="tnum">{recents.length}</span>
							</div>
							{recents.length > 0 ? (
								<ul className="space-y-0.5 p-1">{recents.map(renderRow)}</ul>
							) : pinned.length === 0 ? (
								<p className="px-2 pb-2 text-[12px] text-subtle" data-cloud-conversations-empty="" data-conversations-empty="">
									{needle
										? `No conversations match “${query.trim()}”`
										: showArchived
											? "No archived conversations"
											: cloudDrainMode
												? "Drain mode — read-only"
												: "No conversations yet"}
								</p>
							) : null}
							{hasMore && onLoadMore && (
								<div className="px-1 pb-1">
									<button
										type="button"
										disabled={loadingMore}
										onClick={onLoadMore}
										data-cloud-load-more=""
										className="flex h-[26px] w-full items-center justify-center rounded-[4px] text-[12px] text-subtle transition-colors hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink disabled:opacity-45"
									>
										{loadingMore ? "Loading more…" : "Load more"}
									</button>
								</div>
							)}
						</section>
					</>
				)}
			</div>
			{rowMenu.menu}
			{livePendingDelete && onDelete && (
				<CloudDeleteConfirmDialog
					conversation={livePendingDelete}
					drainMode={cloudDrainMode}
					verifiedReceipt={verifiedExports?.[livePendingDelete.id]}
					hasVerifiedExport={Boolean(
						livePendingDelete.lifecycleState === "sealed" &&
							hasVerifiedExport?.(livePendingDelete),
					)}
					{...(onVerifyBackupFile ? { onVerifyLocalFile: onVerifyBackupFile } : {})}
					onConfirm={(opts) => {
						const target = livePendingDelete;
						setPendingDelete(null);
						onDelete(target, opts);
					}}
					onCancel={() => setPendingDelete(null)}
				/>
			)}
		</div>
	);
}
