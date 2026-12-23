/**
 * VS Code / Carrel style compact `24px` bottom status line for Code Mode (`docs/specs/DESIGN_SYSTEM.md`).
 * Left cluster: Git branch, changed file count, clickable diagnostics (`⊗ 0 ⚠ 0` -> `F8`), and inline LSP status trigger.
 * Right cluster: Live cursor `Ln X, Col Y` (+ selection), indentation, encoding (`UTF-8` / `UTF-8 with BOM`), EOL (`LF`/`CRLF`), and language.
 * Zero `monaco-editor` imports; subscribes to lightweight `editor-status` and `lsp-bridge-handle` external stores.
 */
import { AlertTriangle, CircleX, GitBranch, Lock } from "lucide-react";
import { useSyncExternalStore } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { cx } from "../../components/ui";
import { tip } from "../chrome/Tooltips";
import { type NodesClient, type NodeView, nodeHasCapability } from "../client";
import { type ClientRole, sanitize } from "../contract";
import { getActiveEditorStatus, subscribeActiveEditorStatus } from "../editor-status";
import { getLspBridge, subscribeLspBridge } from "../lsp-bridge-handle";
import { LspStatusPill } from "./LspStatusPill";
import type { WorkspaceTab } from "./model";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };
const NOOP_UNSUB = () => () => {};
const GET_ZERO = () => 0;

const ITEM_BTN =
	"inline-flex h-[20px] shrink-0 items-center gap-1 rounded-[4px] px-1.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-ink outline-none focus-visible:outline-2 focus-visible:outline-accent";
const ITEM_STATIC = "inline-flex h-[20px] shrink-0 items-center gap-1 px-1.5 text-[11px] text-muted";

export interface CodeStatusBarProps {
	nodeId: string;
	nodeView: NodeView | undefined;
	client?: NodesClient | null;
	clientRole?: ClientRole;
	activeTab: WorkspaceTab | undefined;
	branch?: string;
	changedFileCount?: number;
	onOpenPlaceMenu?: (anchor: HTMLElement) => void;
	onOpenChanges?: () => void;
}

export function CodeStatusBar({
	nodeId,
	nodeView,
	client,
	clientRole,
	activeTab,
	branch,
	changedFileCount = 0,
	onOpenPlaceMenu,
	onOpenChanges,
}: CodeStatusBarProps) {
	const editorStatus = useSyncExternalStore(subscribeActiveEditorStatus, getActiveEditorStatus);
	const bridge = useSyncExternalStore(subscribeLspBridge, getLspBridge);
	useSyncExternalStore(bridge?.subscribeStatus ?? NOOP_UNSUB, bridge?.getStatusRevision ?? GET_ZERO);

	const lspCapable = nodeHasCapability(nodeView, "lsp");
	const counts = lspCapable && bridge ? bridge.getNodeMarkerCounts(nodeId) : { errors: 0, warnings: 0 };
	const activeFilePath = activeTab?.kind === "file" ? activeTab.path : undefined;

	const isCodeTab = activeTab?.kind === "file" || activeTab?.kind === "diff" || activeTab?.kind === "lsp-target";
	const liveStatus =
		isCodeTab && editorStatus && editorStatus.nodeId === nodeId && editorStatus.tabKey === activeTab.id ? editorStatus : null;

	const selectionLabel =
		liveStatus && liveStatus.selectedChars > 0
			? liveStatus.selectedLines > 1
				? `(${liveStatus.selectedLines} lines, ${liveStatus.selectedChars} selected)`
				: `(${liveStatus.selectedChars} selected)`
			: null;

	return (
		<footer
			aria-label="Editor status"
			data-code-status-bar=""
			className="flex h-[24px] shrink-0 items-center justify-between gap-2 border-t border-line bg-[var(--ws-shell,var(--color-sidebar))] px-2 text-[11px] text-muted select-none"
		>
			<div className="flex min-w-0 items-center gap-1 overflow-hidden">
				{branch &&
					(onOpenPlaceMenu ? (
						<button
							type="button"
							onClick={(event) => onOpenPlaceMenu(event.currentTarget)}
							className={cx(ITEM_BTN, "max-w-[180px]")}
							{...tip("Switch worktree / branch")}
							data-status-branch=""
						>
							<GitBranch size={11} {...ICON} className="shrink-0" />
							<span className="truncate font-medium">{sanitize(branch)}</span>
						</button>
					) : (
						<span className={cx(ITEM_STATIC, "max-w-[180px]")} data-status-branch="">
							<GitBranch size={11} {...ICON} className="shrink-0" />
							<span className="truncate font-medium">{sanitize(branch)}</span>
						</span>
					))}

				{changedFileCount > 0 && onOpenChanges && (
					<button
						type="button"
						onClick={onOpenChanges}
						className={ITEM_BTN}
						{...tip("Show changed files")}
						data-status-changes={changedFileCount}
					>
						<span className="tnum">{changedFileCount} changed</span>
					</button>
				)}

				{lspCapable && (
					<button
						type="button"
						disabled={!bridge || (counts.errors === 0 && counts.warnings === 0)}
						onClick={() => bridge?.navigateNodeMarkers(nodeId, 1)}
						aria-label={`Problems: ${counts.errors} errors, ${counts.warnings} warnings`}
						{...tip("Go to next problem (F8)")}
						data-status-problems=""
						className={cx(ITEM_BTN, "gap-1.5 disabled:hover:bg-transparent disabled:hover:text-muted")}
					>
						<span className={cx("inline-flex items-center gap-0.5 tnum", counts.errors > 0 && "text-red")}>
							<CircleX size={11} {...ICON} className="shrink-0" />
							<span data-status-errors={counts.errors}>{counts.errors}</span>
						</span>
						<span className={cx("inline-flex items-center gap-0.5 tnum", counts.warnings > 0 && "text-yellow")}>
							<AlertTriangle size={11} {...ICON} className="shrink-0" />
							<span data-status-warnings={counts.warnings}>{counts.warnings}</span>
						</span>
					</button>
				)}

				{activeFilePath && (
					<LspStatusPill
						nodeId={nodeId}
						nodeView={nodeView}
						filePath={activeFilePath}
						client={client}
						{...(clientRole ? { clientRole } : {})}
						variant="status-bar"
						popoverSide="top"
						popoverAlign="start"
						hideDiagnosticsCount
					/>
				)}
			</div>

			<div className="flex shrink-0 items-center gap-0.5">
				{liveStatus ? (
					<>
						{liveStatus.readOnly && (
							<span className={ITEM_STATIC} data-status-readonly="">
								<Lock size={11} {...ICON} className="shrink-0 text-subtle" />
								<span>Read-only</span>
							</span>
						)}
						<span className={cx(ITEM_STATIC, "tnum")} data-status-cursor="">
							Ln {liveStatus.line}, Col {liveStatus.column}
							{selectionLabel ? ` ${selectionLabel}` : ""}
						</span>
						<span className={cx(ITEM_STATIC, "tnum hidden sm:inline-flex")} data-status-indent="">
							{liveStatus.insertSpaces ? `Spaces: ${liveStatus.tabSize}` : `Tab Size: ${liveStatus.tabSize}`}
						</span>
						<span className={cx(ITEM_STATIC, "hidden md:inline-flex")} data-status-encoding="">
							{liveStatus.encoding}
						</span>
						<span className={cx(ITEM_STATIC, "hidden sm:inline-flex")} data-status-eol="">
							{liveStatus.eol}
						</span>
						<span className={cx(ITEM_STATIC, "font-medium text-ink/80")} data-status-language="">
							{liveStatus.languageLabel}
						</span>
					</>
				) : activeTab?.kind === "diff" ? (
					<span className={ITEM_STATIC} data-status-mode="diff">
						Diff
					</span>
				) : null}
			</div>
		</footer>
	);
}
