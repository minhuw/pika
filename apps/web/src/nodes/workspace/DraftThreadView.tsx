import { Check, ChevronDown } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon, uiIcon } from "../../components/icons";
import { cx } from "../../components/ui";
import {
	DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuHint, DropdownMenuIcon,
	DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import { Input } from "../../components/ui-shadcn/input";
import { Switch } from "../../components/ui-shadcn/switch";
import type { LogicalProject, WorkspaceSummary } from "../../lib/types";
import { FolderPathField, formatDisplayPath } from "../chrome/FolderPathField";
import { FolderPickerDialog, normalizeFolderPath, resolveAbsFolderPath } from "../chrome/FolderPickerDialog";
import { buildQuickRoots, loadRecentFolders, makeNodeListFolders, saveRecentFolder } from "../chrome/folderPickerWiring";
import { homePath } from "../client";
import { sanitize, type AgentImage, type AgentThinkingLevel, type Checkout, type ServiceTier } from "../contract";
import { normalizeFileListRoot } from "../file-list-cache";
import { baseName, expandHome, type NodeFiles } from "../files";
import { resolveSlashCommands } from "../slash-commands";
import type { DraftPlace } from "../message-drafts";
import { ComposerDock, type ComposerSubmitPayload, type HarnessModelProvider, type HarnessSlashCommand } from "./ComposerDock";
import { findModelMetadata, loadModelPreferences, saveLastSelection, type ModelPreferences } from "./modelPreferences";
import { makesWorktrees, visibleWorktrees, worktreePathFor, worktreeSlug } from "./places";
import { computeLocalProjectKey, projectDisplayName, resolveCheckoutRepoKey, resolveDefaultProjectContext } from "./projectContext";
import { ProjectContextSelector } from "./ProjectContextSelector";
import type { SurfaceContextChip } from "./surfaceContext";
import { clampThinkingToSupported } from "./ThinkingEffortPicker";
import { errorMessage, useDraftLanguage, useWorkspaceFilePaths } from "./threadCanvasHooks";

export interface DraftThreadSubmitParams {
	review?: import("./fileReview").DraftReview;
	cwd: string;
	checkoutId?: string;
	createWorktreeBranch?: string;
	workspaceId?: string;
	/** Resolved logical Project ID (`proj_...`), or `null` when explicitly unscoped. */
	projectId?: string | null;
	provider?: string;
	model?: string;
	thinking?: AgentThinkingLevel;
	serviceTier?: ServiceTier;
	language?: string;
	message: string;
	images: AgentImage[];
	messageId?: string;
	/** Where the message is kept until an agent has it. */
	draftPlace?: DraftPlace;
}

export interface DraftNodeOption {
	id: string;
	name: string;
}

export interface OpenSpawnDialogContext {
	/** Selected working directory from the draft target picker, if valid. */
	cwd?: string;
	/** Resolved M:N logical Project ID (`proj_...`), or explicit `null` (Unscoped); omitted when unlinked. */
	projectId?: string | null;
	/** Human-readable display label for the selected Project context. */
	projectLabel?: string;
	/** Effective canonical physical repo key for the selected draft target, if known. */
	repoKey?: string | null;
}

export interface DraftTargetControllerOptions {
	nodeId?: string;
	nodeName: string;
	home: string;
	checkouts: readonly Checkout[];
	activeWorktreePath?: string;
	initialWorkspaceId?: string;
	/** Logical Projects (`GET /api/v1/projects`) for M:N repo↔project context resolution. */
	logicalProjects?: readonly LogicalProject[];
	/** Canonical physical repo key (`repo:...` or `local:<nodeId>:<16hex>`) when known from `ProjectKeys`. */
	repoKey?: string | null;
	/** Currently active sidebar logical Project ID (`proj_...`) used as default when a repo belongs to 2+ Projects. */
	activeProjectId?: string | null;
	/** Opens the M:N Project Manager dialog. */
	onOpenProjectManager?: () => void;
	providers?: readonly HarnessModelProvider[];
	filePaths?: readonly string[];
	files?: NodeFiles;
	listFolders?: (dir: string) => Promise<string[]>;
	onPickNative?: (defaultPath?: string) => Promise<string | null>;
	connected?: boolean;
	active?: boolean;
}

export interface DraftThreadViewProps extends Omit<DraftTargetControllerOptions, "active"> {
	availableNodes?: readonly DraftNodeOption[];
	onSelectNode?: (nodeId: string, options?: { workspaceId?: string }) => void;
	workspaces?: readonly WorkspaceSummary[];
	onCreateWorkspace?: () => void;
	availableCommands?: readonly HarnessSlashCommand[];
	canManageProviders?: boolean;
	onConnectProvider?: (providerId?: string) => void;
	onOpenSpawnDialog?: (context?: OpenSpawnDialogContext) => void;
	surfaceChips?: readonly SurfaceContextChip[];
	onDismissSurfaceChip?: (id: string) => void;
	onConsumeSurfaceChips?: (chips: readonly SurfaceContextChip[]) => void;
	onSelectSurfaceChip?: (chip: SurfaceContextChip) => void;
	compact?: boolean;
	onSubmitDraft: (params: DraftThreadSubmitParams) => Promise<void>;
	className?: string;
}

export interface DraftTargetOption {
	key: string;
	checkout: Checkout;
	path: string;
	checkoutName: string;
	branch?: string;
	isMain: boolean;
	canCreateWorktree: boolean;
}

const normalizeDirPath = (path: string | undefined) => (!path ? "" : path.length > 1 ? path.replace(/\/+$/, "") : path);
const EMPTY_LOGICAL_PROJECTS: readonly LogicalProject[] = [];

export function buildTargetOptions(checkouts: readonly Checkout[]): DraftTargetOption[] {
	const options: DraftTargetOption[] = [];
	for (const checkout of checkouts) {
		const checkoutName = sanitize(checkout.name || baseName(checkout.path));
		const canCreateWorktree = makesWorktrees(checkout);
		const worktrees = visibleWorktrees(checkout);
		if (checkout.kind === "folder" || worktrees.length === 0) {
			options.push({ key: `${checkout.id}:${checkout.path}`, checkout, path: checkout.path, checkoutName, isMain: true, canCreateWorktree });
			continue;
		}
		for (const wt of worktrees) {
			const branch = wt.branch ? sanitize(wt.branch) : wt.head?.slice(0, 7);
			options.push({
				key: `${checkout.id}:${wt.path}`, checkout, path: wt.path, checkoutName,
				...(branch ? { branch } : {}), isMain: wt.isMain, canCreateWorktree,
			});
		}
	}
	return options;
}

function DraftCheckmark({ active }: { active: boolean }) {
	return <DropdownMenuIcon>{active ? <Check {...uiIcon(14)} /> : null}</DropdownMenuIcon>;
}

function TargetOptionItem({
	label, path, home, active, dataAttr, onClick,
}: {
	label: string; path: string; home: string; active: boolean; dataAttr: Record<string, string>; onClick: () => void;
}) {
	return (
		<DropdownMenuItem {...dataAttr} onClick={onClick}>
			<DraftCheckmark active={active} />
			<span className={cx("shrink-0", active && "font-medium")}>{label}</span>
			<DropdownMenuHint className="ml-auto font-mono text-meta">{homePath(path, home)}</DropdownMenuHint>
		</DropdownMenuItem>
	);
}

function DraftFieldRow({ inputId, label, dataAttr, children }: { inputId: string; label: string; dataAttr: string; children: ReactNode }) {
	return (
		<div className="flex flex-wrap items-center gap-2 rounded-xs border border-line bg-soft px-2.5 py-1.5" {...{ [dataAttr]: "" }}>
			<label htmlFor={inputId} className="shrink-0 text-ui font-medium text-muted">
				{label}
			</label>
			{children}
		</div>
	);
}

/** Shared stateful controller for Draft Thread target directory, isolated worktree, sticky prefs, and SWR `@file` candidates. */
export function useDraftTargetController({
	nodeId, nodeName, home, checkouts, activeWorktreePath, initialWorkspaceId, logicalProjects = EMPTY_LOGICAL_PROJECTS, repoKey, activeProjectId, providers = [], filePaths, files, listFolders, onPickNative, connected = true, active = true,
}: DraftTargetControllerOptions) {
	const targets = useMemo(() => buildTargetOptions(checkouts), [checkouts]);
	const initialTarget = useMemo(
		() => (activeWorktreePath ? targets.find((item) => item.path === activeWorktreePath) : undefined) ?? targets[0],
		[activeWorktreePath, targets],
	);

	const recentKey = nodeId || nodeName;
	const [selectedTargetKey, setSelectedTargetKey] = useState<string | null>(() => initialTarget?.key ?? null);
	const [useCustomPath, setUseCustomPath] = useState<boolean>(() => !initialTarget);
	const [customPath, setCustomPath] = useState<string>(() => homePath(activeWorktreePath || home || "/", home));
	const [recentFolders, setRecentFolders] = useState<string[]>(() => loadRecentFolders(recentKey));
	const [createWorktree, setCreateWorktree] = useState(false);
	const [branchName, setBranchName] = useState("");
	const [workspaceId, setWorkspaceId] = useState<string | undefined>(() => initialWorkspaceId);
	const [projectSelection, setProjectSelection] = useState<{ repoKey: string | null; projectId: string | null } | null>(null);
	const [menuPickerOpen, setMenuPickerOpen] = useState(false);
	const [menuPickerInitialPath, setMenuPickerInitialPath] = useState(() => resolveAbsFolderPath(activeWorktreePath || home || "/", home));
	const [menuPickerNotice, setMenuPickerNotice] = useState<string>();
	const menuNativePickingRef = useRef(false);

	const [prefs, setPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const [provider, setProvider] = useState<string | undefined>(() => prefs.lastModel?.provider);
	const [modelId, setModelId] = useState<string | undefined>(() => prefs.lastModel?.modelId);
	const [thinking, setThinking] = useState<AgentThinkingLevel>(() => prefs.lastThinking ?? "medium");
	const [serviceTier, setServiceTier] = useState<ServiceTier | undefined>(() => prefs.lastServiceTier);
	const [responseLanguage, handleResponseLanguageChange] = useDraftLanguage();
	const [error, setError] = useState<string>();
	const [mentionRequested, setMentionRequested] = useState(false);

	useEffect(() => { setRecentFolders(loadRecentFolders(recentKey)); }, [recentKey]);
	useEffect(() => { setWorkspaceId(initialWorkspaceId); }, [initialWorkspaceId]);

	const resolvedListFolders = useMemo(() => listFolders ?? makeNodeListFolders(files), [files, listFolders]);
	const quickRoots = useMemo(() => buildQuickRoots(checkouts, home), [checkouts, home]);
	const canBrowseFolder = Boolean(onPickNative || resolvedListFolders);
	const selectedTarget = useMemo(
		() => (useCustomPath ? undefined : (selectedTargetKey ? targets.find((item) => item.key === selectedTargetKey) : undefined) ?? initialTarget),
		[initialTarget, selectedTargetKey, targets, useCustomPath],
	);

	const isCustomMode = useCustomPath || !selectedTarget;
	const canIsolateWorktree = !isCustomMode && Boolean(selectedTarget?.canCreateWorktree);
	const isolateActive = canIsolateWorktree && createWorktree;

	const effectiveRepoKey = useMemo(() => {
		if (targets.length === 0) {
			if (repoKey) return repoKey;
			if (nodeId) {
				const expanded = expandHome(customPath.trim(), home);
				if (expanded) return computeLocalProjectKey(nodeId, expanded);
			}
			return null;
		}
		if (isCustomMode) {
			if (nodeId) {
				const expanded = expandHome(customPath.trim(), home);
				if (expanded) return computeLocalProjectKey(nodeId, expanded);
			}
			return null;
		}
		if (repoKey && selectedTarget?.key === initialTarget?.key) return repoKey;
		if (selectedTarget) {
			return resolveCheckoutRepoKey(selectedTarget.checkout, undefined, nodeId);
		}
		return null;
	}, [customPath, home, initialTarget?.key, isCustomMode, nodeId, repoKey, selectedTarget, targets.length]);

	const explicitProjectId =
		projectSelection && projectSelection.repoKey === effectiveRepoKey ? projectSelection.projectId : undefined;
	const setExplicitProjectId = (nextProjectId: string | null) => {
		setProjectSelection({ repoKey: effectiveRepoKey, projectId: nextProjectId });
	};
	const projectContext = useMemo(
		() =>
			resolveDefaultProjectContext({
				projects: logicalProjects,
				repoKey: effectiveRepoKey,
				activeSidebarProjectId: activeProjectId ?? null,
				explicitProjectId,
			}),
		[activeProjectId, effectiveRepoKey, explicitProjectId, logicalProjects],
	);

	const targetPathSet = useMemo(() => new Set(targets.map((item) => normalizeDirPath(item.path))), [targets]);
	const filteredRecentFolders = useMemo(
		() => recentFolders.filter((path) => !targetPathSet.has(normalizeDirPath(path))),
		[recentFolders, targetPathSet],
	);

	const normalizedHome = useMemo(() => normalizeDirPath(home), [home]);
	const activeDirectory = useMemo(
		() => normalizeFileListRoot(isCustomMode ? customPath.trim() : selectedTarget.path, home),
		[customPath, home, isCustomMode, selectedTarget],
	);
	const isBroadRoot = !activeDirectory || activeDirectory === "/" || (normalizedHome !== "" && activeDirectory === normalizedHome);
	const { filePaths: resolvedFilePaths, loading: filePathsLoading } = useWorkspaceFilePaths({
		files, root: activeDirectory, home, enabled: active && connected && !isBroadRoot && (!isCustomMode || mentionRequested),
		preloaded: filePaths, requireEnabledForPaths: true,
	});

	const previewWorktreePath = useMemo(
		() => (isolateActive && selectedTarget ? worktreePathFor(selectedTarget.checkout, branchName) : undefined),
		[branchName, isolateActive, selectedTarget],
	);

	const groupedByCheckout = useMemo(() => {
		const groups: Array<{ checkout: Checkout; name: string; items: DraftTargetOption[] }> = [];
		const map = new Map<string, { checkout: Checkout; name: string; items: DraftTargetOption[] }>();
		for (const item of targets) {
			let group = map.get(item.checkout.id);
			if (!group) {
				group = { checkout: item.checkout, name: item.checkoutName, items: [] };
				map.set(item.checkout.id, group);
				groups.push(group);
			}
			group.items.push(item);
		}
		return groups;
	}, [targets]);

	const activeModelMeta = useMemo(() => findModelMetadata(providers, provider, modelId), [modelId, provider, providers]);

	const applyPickedFolder = (pickedAbsPath: string) => {
		const abs = normalizeFolderPath(pickedAbsPath);
		if (!abs) return;
		const matched = targets.find((item) => normalizeDirPath(item.path) === abs);
		if (matched) {
			setUseCustomPath(false);
			setSelectedTargetKey(matched.key);
			if (!matched.canCreateWorktree) setCreateWorktree(false);
			setError(undefined);
			return;
		}
		setUseCustomPath(true);
		setCreateWorktree(false);
		setCustomPath(formatDisplayPath(abs, home));
		setMentionRequested(false);
		setError(undefined);
		setRecentFolders(saveRecentFolder(recentKey, abs));
	};

	const handleMenuBrowseFolder = async (disabled = false) => {
		if (!connected || disabled) return;
		const startDir = resolveAbsFolderPath(isCustomMode ? customPath : selectedTarget?.path || activeWorktreePath || home || "/", home);
		const openRemote = (notice?: string) => {
			setMenuPickerNotice(notice);
			setMenuPickerInitialPath(startDir);
			setMenuPickerOpen(true);
		};
		setMenuPickerNotice(undefined);
		setError(undefined);

		if (onPickNative) {
			if (menuNativePickingRef.current) return;
			menuNativePickingRef.current = true;
			try {
				const picked = await onPickNative(startDir);
				if (picked?.trim()) applyPickedFolder(picked);
			} catch (failure) {
				const message = errorMessage(failure);
				if (resolvedListFolders) openRemote(`Native picker unavailable (${message}); browsing folders on ${nodeName}.`);
				else setError(`Could not open folder picker: ${message}`);
			} finally {
				menuNativePickingRef.current = false;
			}
			return;
		}
		if (resolvedListFolders) openRemote();
	};

	const updatePrefs = (patch: Parameters<typeof saveLastSelection>[0]) => setPrefs((cur) => saveLastSelection(patch, cur));

	const handleSelectModel = (nextProvider: string, nextModelId: string, nextServiceTier?: ServiceTier, nextThinking?: AgentThinkingLevel) => {
		setProvider(nextProvider);
		setModelId(nextModelId);
		if (nextServiceTier) setServiceTier(nextServiceTier);
		if (nextThinking) setThinking(nextThinking);
		updatePrefs({
			provider: nextProvider, modelId: nextModelId,
			...(nextServiceTier ? { serviceTier: nextServiceTier } : {}),
			...(nextThinking ? { thinking: nextThinking } : {}),
		});
	};
	const handleThinkingChange = (nextThinking: AgentThinkingLevel) => {
		setThinking(nextThinking);
		updatePrefs({ thinking: nextThinking });
	};
	const handleServiceTierChange = (nextTier: ServiceTier) => {
		setServiceTier(nextTier);
		updatePrefs({ serviceTier: nextTier });
	};

	const buildSubmitParams = (payload: ComposerSubmitPayload): { params: DraftThreadSubmitParams; saveCustomCwd?: string } => {
		setError(undefined);
		let resolvedCwd: string;
		let checkoutId: string | undefined;
		let createWorktreeBranch: string | undefined;

		if (isCustomMode) {
			const expanded = expandHome(customPath.trim(), home);
			if (!expanded) {
				const err = new Error("Working directory must be an absolute path or start with ~.");
				setError(err.message);
				throw err;
			}
			resolvedCwd = normalizeDirPath(expanded);
		} else {
			resolvedCwd = selectedTarget.path;
			checkoutId = selectedTarget.checkout.id;
			if (isolateActive) {
				const trimmedBranch = branchName.trim();
				if (!trimmedBranch || !worktreeSlug(trimmedBranch)) {
					const err = new Error("Enter a branch name for the new isolated worktree.");
					setError(err.message);
					throw err;
				}
				createWorktreeBranch = trimmedBranch;
			}
		}

		const effectiveThinking =
			activeModelMeta?.reasoning === false
				? undefined
				: activeModelMeta?.thinkingLevels
					? clampThinkingToSupported(thinking, activeModelMeta.thinkingLevels)
					: thinking;

		setPrefs(saveLastSelection({
			...(provider && modelId ? { provider, modelId } : {}),
			...(effectiveThinking ? { thinking: effectiveThinking } : {}),
			...(serviceTier ? { serviceTier } : {}),
		}, prefs));

		const includeProjectId =
			projectContext.mode !== "none" ||
			explicitProjectId !== undefined ||
			projectContext.projectId !== null;

		const params: DraftThreadSubmitParams = {
			cwd: resolvedCwd,
			...(checkoutId ? { checkoutId } : {}),
			...(createWorktreeBranch ? { createWorktreeBranch } : {}),
			...(workspaceId ? { workspaceId } : {}),
			...(includeProjectId ? { projectId: projectContext.projectId } : {}),
			...(provider && modelId ? { provider, model: modelId } : modelId ? { model: modelId } : {}),
			...(effectiveThinking ? { thinking: effectiveThinking } : {}),
			...(serviceTier ? { serviceTier } : {}),
			...(responseLanguage ? { language: responseLanguage } : {}),
			message: payload.message,
			...(payload.review && { review: payload.review }),
			...(payload.messageId && { messageId: payload.messageId }),
			images: payload.images,
		};
		const saveCustomCwd = isCustomMode && !targetPathSet.has(normalizeDirPath(resolvedCwd)) ? resolvedCwd : undefined;
		return { params, ...(saveCustomCwd ? { saveCustomCwd } : {}) };
	};

	const recordRecentCustomCwd = (cwd: string | undefined) => {
		if (cwd) setRecentFolders(saveRecentFolder(recentKey, cwd));
	};

	const targetTriggerLabel = isCustomMode
		? homePath(customPath.trim() || home || "/", home)
		: selectedTarget.branch
			? `${selectedTarget.checkoutName} · ${selectedTarget.branch}`
			: selectedTarget.checkoutName;

	const spawnDialogContext = useMemo<OpenSpawnDialogContext>(() => {
		const includeProjectId =
			projectContext.mode !== "none" ||
			explicitProjectId !== undefined ||
			projectContext.projectId !== null;
		const resolvedDraftCwd = isCustomMode
			? (() => {
					const expanded = expandHome(customPath.trim(), home);
					return expanded ? normalizeDirPath(expanded) : undefined;
				})()
			: selectedTarget.path;
		const resolvedProjectLabel = includeProjectId
			? projectContext.projectId === null
				? "Unscoped"
				: (() => {
						const matched = logicalProjects.find((p) => p.id === projectContext.projectId);
						return matched ? projectDisplayName(matched) : projectContext.projectId;
					})()
			: undefined;
		return {
			...(resolvedDraftCwd ? { cwd: resolvedDraftCwd } : {}),
			...(includeProjectId ? { projectId: projectContext.projectId } : {}),
			...(resolvedProjectLabel ? { projectLabel: resolvedProjectLabel } : {}),
			...(effectiveRepoKey !== null ? { repoKey: effectiveRepoKey } : {}),
		};
	}, [customPath, effectiveRepoKey, explicitProjectId, home, isCustomMode, logicalProjects, projectContext.mode, projectContext.projectId, selectedTarget]);

	return {
		targets, selectedTarget, isCustomMode, canIsolateWorktree, isolateActive, groupedByCheckout, filteredRecentFolders,
		activeDirectory, resolvedFilePaths, filePathsLoading, previewWorktreePath, targetTriggerLabel, canBrowseFolder,
		resolvedListFolders, quickRoots, onPickNative, customPath, setCustomPath, createWorktree, setCreateWorktree,
		branchName, setBranchName, workspaceId, setWorkspaceId, setUseCustomPath, setSelectedTargetKey, setMentionRequested, mentionRequested,
		effectiveRepoKey, projectContext, explicitProjectId, setExplicitProjectId, spawnDialogContext,
		menuPickerOpen, setMenuPickerOpen, menuPickerInitialPath, menuPickerNotice, setMenuPickerNotice,
		applyPickedFolder, handleMenuBrowseFolder, prefs, setPrefs, provider, modelId, thinking, serviceTier, responseLanguage,
		handleSelectModel, handleThinkingChange, handleServiceTierChange, handleResponseLanguageChange, error, setError,
		buildSubmitParams, recordRecentCustomCwd,
	};
}

export type DraftTargetController = ReturnType<typeof useDraftTargetController>;

export interface DraftTargetHeaderProps {
	nodeId?: string;
	nodeName: string;
	availableNodes?: readonly DraftNodeOption[];
	onSelectNode?: (nodeId: string, options?: { workspaceId?: string }) => void;
	workspaces?: readonly WorkspaceSummary[];
	onCreateWorkspace?: () => void;
	logicalProjects?: readonly LogicalProject[];
	repoKey?: string | null;
	activeProjectId?: string | null;
	onOpenProjectManager?: () => void;
	home: string;
	controller: DraftTargetController;
	connected: boolean;
	disabled?: boolean;
	compact?: boolean;
	onOpenSpawnDialog?: (context?: OpenSpawnDialogContext) => void;
}

export function DraftTargetHeader({
	nodeId, nodeName, availableNodes, onSelectNode, workspaces, onCreateWorkspace, logicalProjects, repoKey, activeProjectId, onOpenProjectManager, home, controller: c, connected, disabled = false, compact = false, onOpenSpawnDialog,
}: DraftTargetHeaderProps) {
	const branchInputId = useId();
	const customPathInputId = useId();
	const worktreeToggleId = useId();
	const controlsDisabled = !connected || disabled;
	const canSwitchNode = Boolean(availableNodes && availableNodes.length > 1 && onSelectNode);
	const selectedWorkspace = workspaces?.find((w) => w.id === c.workspaceId);

	const selectCustom = (folderPath?: string) => {
		c.setUseCustomPath(true);
		c.setCreateWorktree(false);
		if (folderPath !== undefined) {
			c.setCustomPath(formatDisplayPath(folderPath, home));
			c.setMentionRequested(false);
		}
		c.setError(undefined);
	};

	const triggerHeight = compact ? "h-6 max-w-full" : "h-7 max-w-[340px]";
	const pickerCls = cx(
		"inline-flex min-w-0 items-center gap-1.5 rounded-sm border border-line bg-sidebar px-2 text-ui text-ink outline-none select-none hover:border-line-strong hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph disabled:opacity-45",
		triggerHeight,
	);

	return (
		<div className="space-y-2 px-0.5">
			<h1 className="text-heading font-semibold text-ink">New Agent</h1>

			<div className="flex flex-wrap items-center gap-2 text-meta text-muted" data-draft-target-bar="">
				{canSwitchNode ? (
					<DropdownMenu modal={false}>
						<DropdownMenuTrigger
							type="button"
							disabled={disabled}
							aria-label={`Target machine: ${nodeName}`}
							data-draft-node={nodeName}
							data-draft-node-picker=""
							className={pickerCls}
						>
							<Icon name="device" {...uiIcon(14)} className="shrink-0 text-muted" />
							<span className="min-w-0 truncate font-medium">{nodeName}</span>
							<ChevronDown {...uiIcon(14)} className="shrink-0 opacity-65" />
						</DropdownMenuTrigger>
						<DropdownMenuContent side="bottom" align="start" sideOffset={4} className="min-w-[200px]" data-draft-node-menu="">
							<DropdownMenuGroup>
								<DropdownMenuLabel>Machine</DropdownMenuLabel>
								{availableNodes!.map((n) => (
									<DropdownMenuItem
										key={n.id}
										data-draft-node-option={n.id}
										onClick={() => {
											if (n.id !== nodeId) onSelectNode!(n.id, c.workspaceId ? { workspaceId: c.workspaceId } : undefined);
										}}
									>
										<DraftCheckmark active={n.id === nodeId} />
										<span className={cx("truncate", n.id === nodeId && "font-medium")}>{n.name}</span>
									</DropdownMenuItem>
								))}
							</DropdownMenuGroup>
						</DropdownMenuContent>
					</DropdownMenu>
				) : (
					<span className="inline-flex items-center gap-1.5 text-ink" data-draft-node={nodeName}>
						<Icon name="device" {...uiIcon(14)} className="shrink-0 text-muted" />
						<span className="font-medium">{nodeName}</span>
					</span>
				)}
				<span className="text-subtle" aria-hidden="true">·</span>

				<DropdownMenu modal={false}>
					<DropdownMenuTrigger
						type="button"
						disabled={controlsDisabled}
						aria-label={`Target directory: ${c.targetTriggerLabel}`}
						data-draft-worktree-picker=""
						className={pickerCls}
					>
						<Icon name={!c.isCustomMode && c.selectedTarget?.checkout.kind === "git" ? "branch" : "folder"} {...uiIcon(14)} className="shrink-0 text-muted" />
						<span className="min-w-0 truncate font-medium">{c.targetTriggerLabel}</span>
						<ChevronDown {...uiIcon(14)} className="shrink-0 opacity-65" />
					</DropdownMenuTrigger>
					<DropdownMenuContent side="bottom" align="start" sideOffset={4} className="min-w-[260px]" data-draft-worktree-menu="">
						{c.groupedByCheckout.map((group) => (
							<DropdownMenuGroup key={group.checkout.id}>
								<DropdownMenuLabel>{group.name}</DropdownMenuLabel>
								{group.items.map((item) => (
									<TargetOptionItem
										key={item.key}
										label={item.branch ?? baseName(item.path)}
										path={item.path}
										home={home}
										active={!c.isCustomMode && c.selectedTarget?.key === item.key}
										dataAttr={{ "data-draft-worktree-option": item.path }}
										onClick={() => {
											c.setUseCustomPath(false);
											c.setSelectedTargetKey(item.key);
											if (!item.canCreateWorktree) c.setCreateWorktree(false);
											c.setError(undefined);
										}}
									/>
								))}
							</DropdownMenuGroup>
						))}
						{c.filteredRecentFolders.length > 0 && (
							<>
								{c.groupedByCheckout.length > 0 && <DropdownMenuSeparator />}
								<DropdownMenuGroup>
									<DropdownMenuLabel>Recent folders</DropdownMenuLabel>
									{c.filteredRecentFolders.map((folderPath) => (
										<TargetOptionItem
											key={folderPath}
											label={baseName(folderPath) || folderPath}
											path={folderPath}
											home={home}
											active={c.isCustomMode && c.activeDirectory === normalizeDirPath(folderPath)}
											dataAttr={{ "data-draft-recent-folder-option": folderPath }}
											onClick={() => selectCustom(folderPath)}
										/>
									))}
								</DropdownMenuGroup>
							</>
						)}
						{(c.groupedByCheckout.length > 0 || c.filteredRecentFolders.length > 0) && <DropdownMenuSeparator />}
						{c.canBrowseFolder && (
							<DropdownMenuItem data-draft-browse-folder-option="" onClick={() => void c.handleMenuBrowseFolder(disabled)}>
								<DropdownMenuIcon><Icon name="folder" {...uiIcon(14)} className="text-muted" /></DropdownMenuIcon>
								<span>Browse folder…</span>
							</DropdownMenuItem>
						)}
						<DropdownMenuItem data-draft-custom-path-option="" onClick={() => selectCustom()}>
							<DraftCheckmark active={c.isCustomMode} />
							<span className={cx(c.isCustomMode && "font-medium")}>Custom path…</span>
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>

				{logicalProjects && logicalProjects.length > 0 && (
					<ProjectContextSelector
						projects={logicalProjects}
						repoKey={c.effectiveRepoKey ?? repoKey ?? null}
						activeSidebarProjectId={activeProjectId ?? null}
						value={c.explicitProjectId}
						onChange={c.setExplicitProjectId}
						{...(onOpenProjectManager ? { onOpenProjectManager } : {})}
						disabled={controlsDisabled}
						compact={compact}
					/>
				)}

				{workspaces !== undefined && (
					<DropdownMenu modal={false}>
						<DropdownMenuTrigger
							type="button"
							disabled={controlsDisabled}
							aria-label={`Target workspace: ${selectedWorkspace ? selectedWorkspace.name : "No workspace"}`}
							data-draft-workspace-picker=""
							className={cx(
								"inline-flex min-w-0 items-center gap-1.5 rounded-sm border border-line bg-sidebar px-2 text-ui outline-none select-none hover:border-line-strong hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph disabled:opacity-45",
								selectedWorkspace ? "text-ink" : "text-muted",
								compact ? "h-6 max-w-full" : "h-7 max-w-[220px]",
							)}
						>
							<Icon name="tokens" {...uiIcon(14)} className="shrink-0 text-muted" />
							<span className={cx("min-w-0 truncate", selectedWorkspace && "font-medium")}>
								{selectedWorkspace ? selectedWorkspace.name : "No workspace"}
							</span>
							<ChevronDown {...uiIcon(14)} className="shrink-0 opacity-65" />
						</DropdownMenuTrigger>
						<DropdownMenuContent side="bottom" align="start" sideOffset={4} className="min-w-[220px]" data-draft-workspace-menu="">
							<DropdownMenuGroup>
								<DropdownMenuLabel>Workspace (optional)</DropdownMenuLabel>
								<DropdownMenuItem
									data-draft-workspace-option=""
									onClick={() => c.setWorkspaceId(undefined)}
								>
									<DraftCheckmark active={!c.workspaceId} />
									<span className={cx(!c.workspaceId && "font-medium")}>No workspace</span>
									<DropdownMenuHint className="ml-auto text-meta">Ungrouped</DropdownMenuHint>
								</DropdownMenuItem>
								{workspaces.length > 0 && <DropdownMenuSeparator />}
								{workspaces.map((ws) => (
									<DropdownMenuItem
										key={ws.id}
										data-draft-workspace-option={ws.id}
										onClick={() => c.setWorkspaceId(ws.id)}
									>
										<DraftCheckmark active={c.workspaceId === ws.id} />
										<span className={cx("truncate", c.workspaceId === ws.id && "font-medium")}>{ws.name}</span>
										<DropdownMenuHint className="ml-auto font-mono text-meta">#{ws.roomName}</DropdownMenuHint>
									</DropdownMenuItem>
								))}
							</DropdownMenuGroup>
							{onCreateWorkspace && (
								<>
									<DropdownMenuSeparator />
									<DropdownMenuItem data-draft-create-workspace="" onClick={onCreateWorkspace}>
										<DropdownMenuIcon><Icon name="plus" {...uiIcon(14)} className="text-muted" /></DropdownMenuIcon>
										<span>New Workspace…</span>
									</DropdownMenuItem>
								</>
							)}
						</DropdownMenuContent>
					</DropdownMenu>
				)}

				{c.canIsolateWorktree && (
					<label htmlFor={worktreeToggleId} className="ml-1 inline-flex items-center gap-1.5 text-ui text-muted select-none hover:text-ink">
						<Switch
							id={worktreeToggleId}
							checked={c.createWorktree}
							disabled={controlsDisabled}
							onCheckedChange={(checked) => { c.setCreateWorktree(checked); c.setError(undefined); }}
							data-draft-worktree-toggle=""
						/>
						<span>New isolated worktree</span>
					</label>
				)}

				{onOpenSpawnDialog && (
					<button
						type="button"
						disabled={controlsDisabled}
						onClick={() => onOpenSpawnDialog(c.spawnDialogContext)}
						className="ml-auto shrink-0 rounded-xs px-1.5 py-0.5 text-meta text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-45"
						data-draft-open-spawn-dialog=""
					>
						More options…
					</button>
				)}
			</div>

			{c.isolateActive && (
				<DraftFieldRow inputId={branchInputId} label="Branch" dataAttr="data-draft-branch-row">
					<Input
						id={branchInputId}
						value={c.branchName}
						disabled={controlsDisabled}
						onChange={(event) => { c.setBranchName(event.target.value); if (c.error) c.setError(undefined); }}
						placeholder="feat/new-branch"
						className={cx(compact ? "h-6" : "h-7", "max-w-[260px] flex-1")}
						data-draft-branch-input=""
					/>
					{c.previewWorktreePath && (
						<span className="min-w-0 truncate font-mono text-meta text-subtle" data-draft-worktree-preview="">
							{homePath(c.previewWorktreePath, home)}
						</span>
					)}
				</DraftFieldRow>
			)}

			{c.isCustomMode && (
				<DraftFieldRow inputId={customPathInputId} label="Directory" dataAttr="data-draft-custom-path-row">
					<FolderPathField
						id={customPathInputId}
						className="min-w-0 flex-1"
						value={c.customPath}
						onChange={(next) => { c.setCustomPath(next); c.setMentionRequested(false); if (c.error) c.setError(undefined); }}
						onBrowseSelect={c.applyPickedFolder}
						home={home}
						nodeName={nodeName}
						{...(c.resolvedListFolders ? { listFolders: c.resolvedListFolders } : {})}
						quickRoots={c.quickRoots}
						{...(c.onPickNative ? { onPickNative: c.onPickNative } : {})}
						placeholder="/path/to/repo or ~/project"
						disabled={controlsDisabled}
						compact={compact}
						browseTitle={`Choose working directory on ${nodeName}`}
						browseConfirmLabel="Select Folder"
						inputProps={{ "data-draft-custom-path-input": "" }}
					/>
				</DraftFieldRow>
			)}
		</div>
	);
}

export function DraftFolderPickerModal({ nodeName, home, controller }: { nodeName: string; home: string; controller: DraftTargetController }) {
	if (!controller.resolvedListFolders) return null;
	const close = () => {
		controller.setMenuPickerOpen(false);
		controller.setMenuPickerNotice(undefined);
	};
	return (
		<FolderPickerDialog
			open={controller.menuPickerOpen}
			nodeName={nodeName}
			home={home}
			initialPath={controller.menuPickerInitialPath}
			title={`Choose working directory on ${nodeName}`}
			confirmLabel="Select Folder"
			{...(controller.menuPickerNotice ? { notice: controller.menuPickerNotice } : {})}
			listFolders={controller.resolvedListFolders}
			quickRoots={controller.quickRoots}
			onSelect={(selectedAbsPath) => { close(); controller.applyPickedFolder(selectedAbsPath); }}
			onCancel={close}
		/>
	);
}

export function DraftThreadView(props: DraftThreadViewProps) {
	const {
		nodeName, home, providers = [], availableCommands = [], canManageProviders = false, onConnectProvider,
		onOpenSpawnDialog, connected = true, surfaceChips, onDismissSurfaceChip, onConsumeSurfaceChips, onSelectSurfaceChip, compact = false, onSubmitDraft, className,
	} = props;
	const controller = useDraftTargetController({ ...props, providers, connected, active: true });
	const [submitting, setSubmitting] = useState(false);
	const resolvedCommands = useMemo(() => resolveSlashCommands("agent", availableCommands), [availableCommands]);

	const handleSubmit = async (payload: ComposerSubmitPayload) => {
		const { params, saveCustomCwd } = controller.buildSubmitParams(payload);
		setSubmitting(true);
		try {
			await onSubmitDraft(params);
			controller.recordRecentCustomCwd(saveCustomCwd);
		} catch (failure) {
			controller.setError(errorMessage(failure));
			throw failure;
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<div
			className={cx(
				"flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-[var(--ws-inset,var(--color-page))] text-ink",
				compact ? "justify-end px-3 py-3" : "items-center justify-center px-5 py-8",
				className,
			)}
			data-draft-thread=""
		>
			<div className={cx("mx-auto flex w-full flex-col gap-3", !compact && "max-w-chat")}>
				<DraftTargetHeader
					nodeId={props.nodeId}
					nodeName={nodeName}
					availableNodes={props.availableNodes}
					onSelectNode={props.onSelectNode}
					workspaces={props.workspaces}
					onCreateWorkspace={props.onCreateWorkspace}
					logicalProjects={props.logicalProjects}
					repoKey={props.repoKey}
					activeProjectId={props.activeProjectId}
					onOpenProjectManager={props.onOpenProjectManager}
					home={home}
					controller={controller}
					connected={connected}
					disabled={submitting}
					compact={compact}
					onOpenSpawnDialog={onOpenSpawnDialog}
				/>

				<ComposerDock
					{...(props.nodeId ? { nodeId: props.nodeId } : {})}
					providers={providers}
					provider={controller.provider}
					modelId={controller.modelId}
					onSelectModel={controller.handleSelectModel}
					canManageProviders={canManageProviders}
					onConnectProvider={onConnectProvider}
					thinking={controller.thinking}
					onThinkingChange={controller.handleThinkingChange}
					{...(controller.serviceTier ? { serviceTier: controller.serviceTier } : {})}
					onChangeServiceTier={controller.handleServiceTierChange}
					{...(controller.responseLanguage ? { responseLanguage: controller.responseLanguage } : {})}
					onChangeResponseLanguage={controller.handleResponseLanguageChange}
					filePaths={controller.resolvedFilePaths}
					filePathsLoading={controller.filePathsLoading}
					onMentionTriggerChange={controller.setMentionRequested}
					availableCommands={resolvedCommands}
					{...(surfaceChips ? { surfaceChips } : {})}
					{...(onDismissSurfaceChip ? { onDismissSurfaceChip } : {})}
					{...(onConsumeSurfaceChips ? { onConsumeSurfaceChips } : {})}
					{...(onSelectSurfaceChip ? { onSelectSurfaceChip } : {})}
					sending={submitting}
					disabled={!connected}
					autoFocus={!compact}
					error={controller.error}
					onDismissError={() => controller.setError(undefined)}
					placeholder={submitting ? "Starting thread…" : compact ? "Ask anything…" : "Ask anything, @ to mention files, / for commands…"}
					onSubmit={handleSubmit}
					modelPreferences={controller.prefs}
					onModelPreferencesChange={controller.setPrefs}
					compact={compact}
					{...(compact ? { className: "max-w-none" } : {})}
				/>
			</div>

			<DraftFolderPickerModal nodeName={nodeName} home={home} controller={controller} />
		</div>
	);
}
