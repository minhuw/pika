/**
 * VS Code / Carrel style compact `24px` bottom status line for Code Mode (`docs/specs/DESIGN_SYSTEM.md`).
 * Left cluster: Git branch, changed file count, clickable diagnostics (`⊗ 0 ⚠ 0` -> `F8`), and inline LSP status trigger.
 * Right cluster: Live cursor `Ln X, Col Y` (+ selection), indentation, encoding (`UTF-8` / `UTF-8 with BOM`), EOL (`LF`/`CRLF`), and language.
 * Zero `monaco-editor` imports; subscribes to lightweight `editor-status` and `lsp-bridge-handle` external stores.
 */
import { AlertTriangle, CircleX, GitBranch, Lock } from "lucide-react";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { uiIcon } from "../../components/icons";
import { cn, StatusBar, StatusBarGroup, StatusBarItem, StatusBarText } from "../../components/ui";
import { tip } from "../chrome/Tooltips";
import { type NodesClient, type NodeView, nodeHasCapability } from "../client";
import { type ClientRole, sanitize } from "../contract";
import {
	getActiveEditorStatus,
	getCodeDocumentActive,
	getDocumentProblems,
	setCodeDocumentSlots,
	subscribeActiveEditorStatus,
	subscribeCodeDocumentActive,
	subscribeDocumentProblems,
} from "../editor-status";
import { normalizePosixPath } from "../files";
import { getLspBridge, subscribeLspBridge } from "../lsp-bridge-handle";
import { LspStatusPill } from "./LspStatusPill";
import type { WorkspaceTab } from "./model";

const NOOP_UNSUB = () => () => {};
const GET_ZERO = () => 0;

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
	const codeDocActive = useSyncExternalStore(subscribeCodeDocumentActive, getCodeDocumentActive);
	const bridge = useSyncExternalStore(subscribeLspBridge, getLspBridge);
	useSyncExternalStore(bridge?.subscribeStatus ?? NOOP_UNSUB, bridge?.getStatusRevision ?? GET_ZERO);
	const leftSlot = useRef<HTMLDivElement>(null);
	const rightSlot = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		setCodeDocumentSlots({ left: leftSlot.current, right: rightSlot.current });
		return () => setCodeDocumentSlots({ left: null, right: null });
	}, []);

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
	const canToggleDocProblems = Boolean(matchedDocProblems?.onToggleProblems);
	const canJumpDocProblems = Boolean(matchedDocProblems?.onJump);
	const problemTip = canToggleDocProblems
		? matchedDocProblems?.problemsOpen
			? "Hide problems"
			: "Show problems"
		: "Go to next problem (F8)";
	const toggleDocProblems = () => {
		if (matchedDocProblems && (matchedDocProblems.errors > 0 || matchedDocProblems.warnings > 0)) {
			if (matchedDocProblems.onToggleProblems) return matchedDocProblems.onToggleProblems();
			if (matchedDocProblems.onJump) return matchedDocProblems.onJump();
		}
		bridge?.navigateNodeMarkers(nodeId, 1);
	};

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
		<StatusBar aria-label="Editor status" data-code-status-bar="" className="h-11 sm:h-6">
			<StatusBarGroup>
				{branch &&
					(onOpenPlaceMenu ? (
						<StatusBarItem
							type="button"
							onClick={(event) => onOpenPlaceMenu(event.currentTarget)}
							className="max-w-[180px]"
							{...tip("Switch worktree / branch")}
							data-status-branch=""
						>
							<GitBranch {...uiIcon(14)} className="shrink-0" />
							<span className="truncate font-medium">{sanitize(branch)}</span>
						</StatusBarItem>
					) : (
						<StatusBarText className="max-w-[180px]" data-status-branch="">
							<GitBranch {...uiIcon(14)} className="shrink-0" />
							<span className="truncate font-medium">{sanitize(branch)}</span>
						</StatusBarText>
					))}

				{changedFileCount > 0 && onOpenChanges && (
					<StatusBarItem type="button" onClick={onOpenChanges} {...tip("Show changed files")} data-status-changes={changedFileCount}>
						<span className="tnum">{changedFileCount} changed</span>
					</StatusBarItem>
				)}

				{showProblems && (
					<StatusBarItem
						type="button"
						disabled={(!bridge && !canToggleDocProblems && !canJumpDocProblems) || (counts.errors === 0 && counts.warnings === 0)}
						onClick={toggleDocProblems}
						aria-label={`Problems: ${counts.errors} errors, ${counts.warnings} warnings`}
						{...(canToggleDocProblems
							? {
									"aria-expanded": matchedDocProblems?.problemsOpen === true,
									...(matchedDocProblems?.problemsId ? { "aria-controls": matchedDocProblems.problemsId } : {}),
								}
							: {})}
						{...tip(problemTip)}
						data-status-problems=""
						className={cn("gap-1.5 disabled:hover:bg-transparent disabled:hover:text-muted")}
					>
						<span className={cn("inline-flex items-center gap-0.5 tnum", counts.errors > 0 && "text-red")}>
							<CircleX {...uiIcon(14)} className="shrink-0" />
							<span data-status-errors={counts.errors}>{counts.errors}</span>
						</span>
						<span className={cn("inline-flex items-center gap-0.5 tnum", counts.warnings > 0 && "text-yellow")}>
							<AlertTriangle {...uiIcon(14)} className="shrink-0" />
							<span data-status-warnings={counts.warnings}>{counts.warnings}</span>
						</span>
					</StatusBarItem>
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

				<div ref={leftSlot} className="flex min-w-0 items-center gap-1" data-code-document-left="" />
			</StatusBarGroup>

			<StatusBarGroup className="shrink-0 justify-end gap-0.5">
				<div ref={rightSlot} className="flex items-center gap-1" data-code-document-right="" />
				{!codeDocActive &&
					(liveStatus ? (
						<>
							{liveStatus.readOnly && (
								<StatusBarText data-status-readonly="">
									<Lock {...uiIcon(14)} className="shrink-0 text-subtle" />
									<span>Read-only</span>
								</StatusBarText>
							)}
							<StatusBarText className="tnum" data-status-cursor="">
								Ln {liveStatus.line}, Col {liveStatus.column}
								{selectionLabel ? ` ${selectionLabel}` : ""}
							</StatusBarText>
							<StatusBarText className="tnum hidden sm:inline-flex" data-status-indent="">
								{liveStatus.insertSpaces ? `Spaces: ${liveStatus.tabSize}` : `Tab Size: ${liveStatus.tabSize}`}
							</StatusBarText>
							<StatusBarText className="hidden md:inline-flex" data-status-encoding="">
								{liveStatus.encoding}
							</StatusBarText>
							<StatusBarText className="hidden sm:inline-flex" data-status-eol="">
								{liveStatus.eol}
							</StatusBarText>
							<StatusBarText className="font-medium text-ink" data-status-language="">
								{liveStatus.languageLabel}
							</StatusBarText>
						</>
					) : activeTab?.kind === "diff" ? (
						<StatusBarText data-status-mode="diff">Diff</StatusBarText>
					) : null)}
			</StatusBarGroup>
		</StatusBar>
	);
}
