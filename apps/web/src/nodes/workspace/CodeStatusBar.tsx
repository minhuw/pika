/**
 * VS Code / Carrel style compact `24px` bottom status line for Code Mode (`docs/specs/DESIGN_SYSTEM.md`).
 * Left cluster: Git branch, changed file count, clickable diagnostics (`⊗ 0 ⚠ 0` -> `F8`), and inline LSP status trigger.
 * Right cluster: Live cursor `Ln X, Col Y` (+ selection), indentation, encoding (`UTF-8` / `UTF-8 with BOM`), EOL (`LF`/`CRLF`), and language.
 * Zero `monaco-editor` imports; subscribes to lightweight `editor-status` and `lsp-bridge-handle` external stores.
 */
import { AlertTriangle, CircleX, GitBranch, Lock } from "lucide-react";
import { useSyncExternalStore } from "react";
import { uiIcon } from "../../components/icons";
import { cn, Pressable } from "../../components/ui";
import { tip } from "../chrome/Tooltips";
import { type NodesClient, type NodeView, nodeHasCapability } from "../client";
import { type ClientRole, sanitize } from "../contract";
import { getActiveEditorStatus, getDocumentProblems, subscribeActiveEditorStatus, subscribeDocumentProblems } from "../editor-status";
import { normalizePosixPath } from "../files";
import { getLspBridge, subscribeLspBridge } from "../lsp-bridge-handle";
import { LspStatusPill } from "./LspStatusPill";
import type { WorkspaceTab } from "./model";

const NOOP_UNSUB = () => () => {};
const GET_ZERO = () => 0;

const ITEM_BTN =
	"inline-flex h-5 shrink-0 items-center gap-1 rounded-xs px-1.5 text-meta text-muted transition-colors hover:bg-hover hover:text-ink outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph";
const ITEM_STATIC = "inline-flex h-5 shrink-0 items-center gap-1 px-1.5 text-meta text-muted";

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
	const docProblems = useSyncExternalStore(subscribeDocumentProblems, getDocumentProblems);
	const bridge = useSyncExternalStore(subscribeLspBridge, getLspBridge);
	useSyncExternalStore(bridge?.subscribeStatus ?? NOOP_UNSUB, bridge?.getStatusRevision ?? GET_ZERO);

	const lspCapable = nodeHasCapability(nodeView, "lsp");
	const activeFilePath = activeTab?.kind === "file" ? activeTab.path : undefined;
	const matchedDocProblems =
		docProblems &&
		(!docProblems.path || (activeFilePath !== undefined && normalizePosixPath(docProblems.path) === normalizePosixPath(activeFilePath)))
			? docProblems
			: null;
	const lspCounts = lspCapable && bridge ? bridge.getNodeMarkerCounts(nodeId) : { errors: 0, warnings: 0 };
	const counts = matchedDocProblems
		? { errors: lspCounts.errors + matchedDocProblems.errors, warnings: lspCounts.warnings + matchedDocProblems.warnings }
		: lspCounts;
	const showProblems = lspCapable || matchedDocProblems !== null;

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
			className="flex h-6 shrink-0 items-center justify-between gap-2 border-t border-line bg-sidebar px-2 text-meta text-muted select-none"
		>
			<div className="flex min-w-0 items-center gap-1 overflow-hidden">
				{branch &&
					(onOpenPlaceMenu ? (
						<Pressable
							type="button"
							onClick={(event) => onOpenPlaceMenu(event.currentTarget)}
							className={cn(ITEM_BTN, "max-w-[180px]")}
							{...tip("Switch worktree / branch")}
							data-status-branch=""
						>
							<GitBranch {...uiIcon(14)} className="shrink-0" />
							<span className="truncate font-medium">{sanitize(branch)}</span>
						</Pressable>
					) : (
						<span className={cn(ITEM_STATIC, "max-w-[180px]")} data-status-branch="">
							<GitBranch {...uiIcon(14)} className="shrink-0" />
							<span className="truncate font-medium">{sanitize(branch)}</span>
						</span>
					))}

				{changedFileCount > 0 && onOpenChanges && (
					<Pressable
						type="button"
						onClick={onOpenChanges}
						className={ITEM_BTN}
						{...tip("Show changed files")}
						data-status-changes={changedFileCount}
					>
						<span className="tnum">{changedFileCount} changed</span>
					</Pressable>
				)}

				{showProblems && (
					<Pressable
						type="button"
						disabled={(!bridge && !matchedDocProblems?.onJump) || (counts.errors === 0 && counts.warnings === 0)}
						onClick={() => {
							if (matchedDocProblems && (matchedDocProblems.errors > 0 || matchedDocProblems.warnings > 0) && matchedDocProblems.onJump) {
								matchedDocProblems.onJump();
							} else {
								bridge?.navigateNodeMarkers(nodeId, 1);
							}
						}}
						aria-label={`Problems: ${counts.errors} errors, ${counts.warnings} warnings`}
						{...tip("Go to next problem (F8)")}
						data-status-problems=""
						className={cn(ITEM_BTN, "gap-1.5 disabled:hover:bg-transparent disabled:hover:text-muted")}
					>
						<span className={cn("inline-flex items-center gap-0.5 tnum", counts.errors > 0 && "text-red")}>
							<CircleX {...uiIcon(14)} className="shrink-0" />
							<span data-status-errors={counts.errors}>{counts.errors}</span>
						</span>
						<span className={cn("inline-flex items-center gap-0.5 tnum", counts.warnings > 0 && "text-yellow")}>
							<AlertTriangle {...uiIcon(14)} className="shrink-0" />
							<span data-status-warnings={counts.warnings}>{counts.warnings}</span>
						</span>
					</Pressable>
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
								<Lock {...uiIcon(14)} className="shrink-0 text-subtle" />
								<span>Read-only</span>
							</span>
						)}
						<span className={cn(ITEM_STATIC, "tnum")} data-status-cursor="">
							Ln {liveStatus.line}, Col {liveStatus.column}
							{selectionLabel ? ` ${selectionLabel}` : ""}
						</span>
						<span className={cn(ITEM_STATIC, "tnum hidden sm:inline-flex")} data-status-indent="">
							{liveStatus.insertSpaces ? `Spaces: ${liveStatus.tabSize}` : `Tab Size: ${liveStatus.tabSize}`}
						</span>
						<span className={cn(ITEM_STATIC, "hidden md:inline-flex")} data-status-encoding="">
							{liveStatus.encoding}
						</span>
						<span className={cn(ITEM_STATIC, "hidden sm:inline-flex")} data-status-eol="">
							{liveStatus.eol}
						</span>
						<span className={cn(ITEM_STATIC, "font-medium text-ink")} data-status-language="">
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
