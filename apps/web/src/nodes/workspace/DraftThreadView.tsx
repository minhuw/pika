import { Check, ChevronDown, MoreHorizontal } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon, uiIcon } from "../../components/icons";
import { cx } from "../../components/ui";
import { Button } from "../../components/ui-shadcn/button";
import { Input } from "../../components/ui-shadcn/input";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui-shadcn/popover";
import { Switch } from "../../components/ui-shadcn/switch";
import type { LogicalProject, WorkspaceSummary } from "../../lib/types";
import { formatDisplayPath } from "../chrome/FolderPathField";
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

function PopoverRowCheck({ active }: { active: boolean }) {
	return (
		<span className="inline-flex w-4 shrink-0 items-center justify-center text-ink" aria-hidden="true">
			{active ? <Check {...uiIcon(14)} /> : null}
		</span>
	);
}

const POPOVER_ROW_CLS =
	"flex h-7 w-full items-center gap-1.5 rounded-sm px-2 text-left text-ui text-ink transition-colors duration-[120ms] outline-none select-none hover:bg-menu-hi focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph disabled:opacity-45";

function TargetOptionRow({
	icon,
	label,
	hint,
	active,
	disabled = false,
	dataAttr,
	onClick,
}: {
	icon: "branch" | "folder";
	label: string;
	hint: string;
	active: boolean;
	disabled?: boolean;
	dataAttr: Record<string, string>;
	onClick: () => void;
}) {
	return (
		<button type="button" disabled={disabled} className={cx(POPOVER_ROW_CLS, active && "bg-soft")} {...dataAttr} onClick={onClick}>
			<PopoverRowCheck active={active} />
			<Icon name={icon} {...uiIcon(14)} className="shrink-0 text-muted" />
			<span className={cx("shrink-0", active && "font-medium")}>{label}</span>
			<span className="ml-auto min-w-0 shrink-[1000] truncate font-mono text-meta text-subtle">{hint}</span>
		</button>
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

	const normalizedHome = useMemo(() => normalizeDirPath(home), [home]);
	const targetPathSet = useMemo(() => new Set(targets.map((item) => normalizeDirPath(item.path))), [targets]);
	const showHomeOption = Boolean(normalizedHome && !targetPathSet.has(normalizedHome));
	const filteredRecentFolders = useMemo(
		() =>
			recentFolders.filter((path) => {
				const norm = normalizeDirPath(path);
				return !targetPathSet.has(norm) && (!normalizedHome || norm !== normalizedHome);
			}),
		[normalizedHome, recentFolders, targetPathSet],
	);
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
		const matched = targets.find((item) => normalizeFolderPath(item.path) === abs);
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
		if (!normalizedHome || abs !== normalizedHome) {
			setRecentFolders(saveRecentFolder(recentKey, abs));
		}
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
		const normalizedResolvedCwd = normalizeDirPath(resolvedCwd);
		const saveCustomCwd =
			isCustomMode && !targetPathSet.has(normalizedResolvedCwd) && (!normalizedHome || normalizedResolvedCwd !== normalizedHome)
				? resolvedCwd
				: undefined;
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
		normalizedHome, showHomeOption,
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

export interface DraftTargetRailProps {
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

/** Codex-style quiet borderless bottom target rail (`<node> / <folder> ⌄` + inline M:N project selector + `⋯`). */
export function DraftTargetRail({
	nodeId,
	nodeName,
	availableNodes,
	onSelectNode,
	workspaces,
	onCreateWorkspace,
	logicalProjects,
	repoKey,
	activeProjectId,
	home,
	controller: c,
	connected,
	disabled = false,
	compact = false,
	onOpenSpawnDialog,
}: DraftTargetRailProps) {
	const branchInputId = useId();
	const customPathInputId = useId();
	const worktreeToggleId = useId();
	const committedDisplayPath = c.isCustomMode || !c.selectedTarget ? c.customPath : formatDisplayPath(c.selectedTarget.path, home);
	const [popoverOpen, setPopoverOpen] = useState(false);
	const [pathInputValue, setPathInputValue] = useState(() => committedDisplayPath);
	const [pathInputError, setPathInputError] = useState<string>();

	const controlsDisabled = !connected || disabled;
	const canSwitchNode = Boolean(availableNodes && availableNodes.length > 1 && onSelectNode);
	const triggerDisabled = canSwitchNode ? disabled : controlsDisabled;
	const selectedWorkspace = workspaces?.find((w) => w.id === c.workspaceId);
	const showMultiProject = Boolean(logicalProjects && logicalProjects.length > 0 && c.projectContext.mode === "multi");
	const pathInputDirty = pathInputValue.trim() !== committedDisplayPath.trim();

	const handlePopoverOpenChange = (next: boolean) => {
		setPathInputValue(committedDisplayPath);
		setPathInputError(undefined);
		setPopoverOpen(next);
	};

	const selectCustom = (folderPath?: string) => {
		c.setUseCustomPath(true);
		c.setCreateWorktree(false);
		if (folderPath !== undefined) {
			const display = formatDisplayPath(folderPath, home);
			c.setCustomPath(display);
			setPathInputValue(display);
			c.setMentionRequested(false);
		}
		c.setError(undefined);
		setPathInputError(undefined);
	};

	const confirmCustomPath = () => {
		const expanded = expandHome(pathInputValue.trim(), c.normalizedHome || "/");
		const abs = expanded ? normalizeFolderPath(expanded) : "";
		if (!abs) {
			setPathInputError("Working directory must be an absolute path or start with ~.");
			return;
		}
		setPathInputError(undefined);
		c.applyPickedFolder(abs);
		setPopoverOpen(false);
	};

	const isolateSuffix = c.isolateActive ? (c.branchName.trim() ? ` · +${c.branchName.trim()}` : " · new worktree") : "";
	const workspaceSuffix = selectedWorkspace ? ` · ${selectedWorkspace.name}` : "";
	const triggerText = `${nodeName} / ${c.targetTriggerLabel}${isolateSuffix}${workspaceSuffix}`;

	return (
		<div
			className={cx(
				"mt-2 flex min-w-0 items-center justify-between gap-2 px-0.5 text-meta text-muted",
				!compact && "mx-auto w-full max-w-chat",
			)}
			data-draft-target-rail=""
			data-draft-target-bar=""
		>
			<div className="flex min-w-0 flex-1 items-center gap-1">
				<Popover open={popoverOpen} onOpenChange={handlePopoverOpenChange} modal={false}>
					<PopoverTrigger
						type="button"
						disabled={triggerDisabled}
						aria-label={`Target: ${triggerText}`}
						data-tip={triggerText}
						data-draft-target-trigger=""
						data-draft-worktree-picker=""
						data-draft-node={nodeName}
						className="-ml-1.5 inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-sm px-1.5 text-meta text-muted transition-colors duration-[120ms] outline-none select-none hover:bg-soft hover:text-ink data-popup-open:bg-soft data-popup-open:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph disabled:opacity-45"
					>
						<Icon name="device" {...uiIcon(14)} className="shrink-0 opacity-80" />
						<span className="min-w-0 truncate">{triggerText}</span>
						<ChevronDown {...uiIcon(14)} className="shrink-0 opacity-65" />
					</PopoverTrigger>

					<PopoverContent
						side="top"
						align="start"
						sideOffset={6}
						className={cx(
							"surface-popover p-2 text-meta",
							compact ? "w-[min(312px,calc(100vw-24px))]" : "w-[min(360px,calc(100vw-24px))]",
						)}
						data-draft-target-popover=""
						data-draft-worktree-menu=""
					>
						{canSwitchNode ? (
							<>
								<div className="px-2 pt-0.5 pb-1 text-meta font-medium text-subtle">Machine</div>
								<div className="space-y-0.5" data-draft-node-menu="">
									{availableNodes!.map((n) => {
										const active = n.id === nodeId;
										return (
											<button
												key={n.id}
												type="button"
												disabled={disabled}
												aria-pressed={active}
												data-draft-node-option={n.id}
												className={cx(POPOVER_ROW_CLS, active && "bg-soft")}
												onClick={() => {
													if (n.id !== nodeId) onSelectNode!(n.id, c.workspaceId ? { workspaceId: c.workspaceId } : undefined);
													setPopoverOpen(false);
												}}
											>
												<PopoverRowCheck active={active} />
												<Icon name="device" {...uiIcon(14)} className="shrink-0 text-muted" />
												<span className={cx("min-w-0 flex-1 truncate", active && "font-medium")}>{n.name}</span>
											</button>
										);
									})}
								</div>
								<div className="my-1.5 h-px bg-line" />
								<div className="px-2 pb-1 text-meta font-medium text-subtle">Folder</div>
							</>
						) : (
							<div className="flex items-center justify-between gap-2 px-2 pt-0.5 pb-1">
								<span className="text-meta font-medium text-subtle">Folder</span>
								<span className="inline-flex min-w-0 items-center gap-1 text-meta text-muted" data-draft-popover-node={nodeName}>
									<Icon name="device" {...uiIcon(14)} className="shrink-0 opacity-75" />
									<span className="truncate">{nodeName}</span>
								</span>
							</div>
						)}

						<div className="max-h-56 space-y-0.5 overflow-y-auto">
							{c.groupedByCheckout.map((group) =>
								group.items.length === 1 ? (
									<TargetOptionRow
										key={group.items[0]!.key}
										icon={group.items[0]!.checkout.kind === "git" ? "branch" : "folder"}
										label={
											group.items[0]!.branch
												? `${group.items[0]!.checkoutName} · ${group.items[0]!.branch}`
												: group.items[0]!.checkoutName
										}
										hint={homePath(group.items[0]!.path, home)}
										active={!c.isCustomMode && c.selectedTarget?.key === group.items[0]!.key}
										disabled={controlsDisabled}
										dataAttr={{ "data-draft-worktree-option": group.items[0]!.path }}
										onClick={() => {
											const item = group.items[0]!;
											c.setUseCustomPath(false);
											c.setSelectedTargetKey(item.key);
											if (!item.canCreateWorktree) c.setCreateWorktree(false);
											c.setError(undefined);
											setPopoverOpen(false);
										}}
									/>
								) : (
									<div key={group.checkout.id} className="space-y-0.5">
										<div className="px-2 pt-1.5 pb-0.5 text-meta font-medium text-subtle">{group.name}</div>
										{group.items.map((item) => (
											<TargetOptionRow
												key={item.key}
												icon="branch"
												label={item.branch ?? baseName(item.path)}
												hint={homePath(item.path, home)}
												active={!c.isCustomMode && c.selectedTarget?.key === item.key}
												disabled={controlsDisabled}
												dataAttr={{ "data-draft-worktree-option": item.path }}
												onClick={() => {
													c.setUseCustomPath(false);
													c.setSelectedTargetKey(item.key);
													if (!item.canCreateWorktree) c.setCreateWorktree(false);
													c.setError(undefined);
													setPopoverOpen(false);
												}}
											/>
										))}
									</div>
								),
							)}

							{c.showHomeOption && (
								<TargetOptionRow
									icon="folder"
									label="~ (Home)"
									hint="~"
									active={c.isCustomMode && c.activeDirectory === c.normalizedHome}
									disabled={controlsDisabled}
									dataAttr={{ "data-draft-home-option": "" }}
									onClick={() => {
										selectCustom(c.normalizedHome);
										setPopoverOpen(false);
									}}
								/>
							)}

							{c.filteredRecentFolders.length > 0 && (
								<div className="space-y-0.5">
									<div className="px-2 pt-1.5 pb-0.5 text-meta font-medium text-subtle">Recent folders</div>
									{c.filteredRecentFolders.map((folderPath) => (
										<TargetOptionRow
											key={folderPath}
											icon="folder"
											label={baseName(folderPath) || folderPath}
											hint={homePath(folderPath, home)}
											active={c.isCustomMode && c.activeDirectory === normalizeDirPath(folderPath)}
											disabled={controlsDisabled}
											dataAttr={{ "data-draft-recent-folder-option": folderPath }}
											onClick={() => {
												selectCustom(folderPath);
												setPopoverOpen(false);
											}}
										/>
									))}
								</div>
							)}
						</div>

						{workspaces !== undefined && (
							<>
								<div className="my-1.5 h-px bg-line" />
								<div className="px-2 pb-1 text-meta font-medium text-subtle">Workspace</div>
								<div className="max-h-36 space-y-0.5 overflow-y-auto" data-draft-workspace-menu="">
									<button
										type="button"
										disabled={controlsDisabled}
										data-draft-workspace-option=""
										className={cx(POPOVER_ROW_CLS, !c.workspaceId && "bg-soft")}
										onClick={() => {
											c.setWorkspaceId(undefined);
											setPopoverOpen(false);
										}}
									>
										<PopoverRowCheck active={!c.workspaceId} />
										<span className={cx("min-w-0 flex-1 truncate", !c.workspaceId && "font-medium")}>No workspace</span>
										<span className="ml-auto shrink-0 text-meta text-subtle">Ungrouped</span>
									</button>
									{workspaces.map((ws) => {
										const active = c.workspaceId === ws.id;
										return (
											<button
												key={ws.id}
												type="button"
												disabled={controlsDisabled}
												data-draft-workspace-option={ws.id}
												className={cx(POPOVER_ROW_CLS, active && "bg-soft")}
												onClick={() => {
													c.setWorkspaceId(ws.id);
													setPopoverOpen(false);
												}}
											>
												<PopoverRowCheck active={active} />
												<span className={cx("min-w-0 flex-1 truncate", active && "font-medium")}>{ws.name}</span>
												<span className="ml-auto shrink-0 font-mono text-meta text-subtle">#{ws.roomName}</span>
											</button>
										);
									})}
									{onCreateWorkspace && (
										<button
											type="button"
											disabled={controlsDisabled}
											data-draft-create-workspace=""
											className={POPOVER_ROW_CLS}
											onClick={() => {
												setPopoverOpen(false);
												onCreateWorkspace();
											}}
										>
											<span className="inline-flex w-4 shrink-0 items-center justify-center text-muted" aria-hidden="true">
												<Icon name="plus" {...uiIcon(14)} />
											</span>
											<span>New Workspace…</span>
										</button>
									)}
								</div>
							</>
						)}

						{c.canIsolateWorktree && (
							<>
								<div className="my-1.5 h-px bg-line" />
								<div className="px-2 py-1">
									<label
										htmlFor={worktreeToggleId}
										className="flex cursor-pointer items-center justify-between gap-2 text-ui text-ink select-none"
									>
										<span className="inline-flex items-center gap-1.5">
											<Icon name="branch" {...uiIcon(14)} className="shrink-0 text-muted" />
											<span>New isolated worktree</span>
										</span>
										<Switch
											id={worktreeToggleId}
											checked={c.createWorktree}
											disabled={controlsDisabled}
											onCheckedChange={(checked) => {
												c.setCreateWorktree(checked);
												c.setError(undefined);
											}}
											data-draft-worktree-toggle=""
										/>
									</label>
									{c.isolateActive && (
										<div className="mt-1.5 space-y-1" data-draft-branch-row="">
											<Input
												id={branchInputId}
												value={c.branchName}
												disabled={controlsDisabled}
												onChange={(event) => {
													c.setBranchName(event.target.value);
													if (c.error) c.setError(undefined);
												}}
												onKeyDown={(event) => {
													if (event.key === "Enter") {
														event.preventDefault();
														setPopoverOpen(false);
													}
												}}
												placeholder="feat/new-branch"
												aria-label="Worktree branch name"
												className="h-7 font-mono text-meta"
												data-draft-branch-input=""
											/>
											{c.previewWorktreePath && (
												<div className="truncate font-mono text-meta text-subtle" data-draft-worktree-preview="">
													{homePath(c.previewWorktreePath, home)}
												</div>
											)}
										</div>
									)}
								</div>
							</>
						)}

						<div className="my-1.5 h-px bg-line" />
						<div className="space-y-1 px-0.5 pt-0.5" data-draft-custom-path-row="">
							<div className="flex items-center gap-1.5">
								<Input
									id={customPathInputId}
									value={pathInputValue}
									disabled={controlsDisabled}
									aria-label="Custom directory"
									aria-invalid={pathInputError ? true : undefined}
									placeholder="/path/to/repo or ~/project"
									spellCheck={false}
									autoComplete="off"
									className="h-7 min-w-0 flex-1 font-mono text-meta"
									data-draft-custom-path-input=""
									onChange={(event) => {
										setPathInputValue(event.target.value);
										if (pathInputError) setPathInputError(undefined);
									}}
									onKeyDown={(event) => {
										if (event.key === "Enter") {
											event.preventDefault();
											confirmCustomPath();
										}
									}}
								/>
								{pathInputDirty && (
									<button
										type="button"
										disabled={controlsDisabled}
										onClick={confirmCustomPath}
										aria-label="Apply directory"
										data-tip="Apply directory"
										data-draft-custom-path-apply=""
										className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm bg-ink text-page transition-opacity duration-[120ms] outline-none hover:opacity-85 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph disabled:opacity-45"
									>
										<Check {...uiIcon(14)} />
									</button>
								)}
								{c.canBrowseFolder && (
									<Button
										type="button"
										variant="outline"
										disabled={controlsDisabled}
										onClick={() => {
											setPopoverOpen(false);
											void c.handleMenuBrowseFolder(disabled);
										}}
										className="h-7 shrink-0 gap-1.5 px-2 text-ui"
										data-draft-browse-folder-option=""
										data-folder-browse=""
									>
										<Icon name="folder" {...uiIcon(14)} className="shrink-0 text-muted" />
										<span>Browse…</span>
									</Button>
								)}
							</div>
							{pathInputError && (
								<p role="alert" className="px-0.5 text-meta text-red" data-draft-path-error="">
									{pathInputError}
								</p>
							)}
						</div>
					</PopoverContent>
				</Popover>

				{showMultiProject && (
					<>
						<span className="shrink-0 text-subtle" aria-hidden="true">·</span>
						<ProjectContextSelector
							projects={logicalProjects!}
							repoKey={c.effectiveRepoKey ?? repoKey ?? null}
							activeSidebarProjectId={activeProjectId ?? null}
							value={c.explicitProjectId}
							onChange={c.setExplicitProjectId}
							disabled={controlsDisabled}
							compact={compact}
							variant="quiet"
							className="min-w-0 shrink"
						/>
					</>
				)}
			</div>

			{onOpenSpawnDialog && (
				<button
					type="button"
					disabled={controlsDisabled}
					onClick={() => onOpenSpawnDialog(c.spawnDialogContext)}
					aria-label="More options"
					data-tip="More options"
					data-draft-open-spawn-dialog=""
					className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-subtle transition-colors duration-[120ms] outline-none hover:bg-soft hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph disabled:opacity-45"
				>
					<MoreHorizontal {...uiIcon(14)} />
				</button>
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
			<div className={cx("mx-auto flex w-full flex-col", !compact && "max-w-chat")}>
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

				<DraftTargetRail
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
			</div>

			<DraftFolderPickerModal nodeName={nodeName} home={home} controller={controller} />
		</div>
	);
}
