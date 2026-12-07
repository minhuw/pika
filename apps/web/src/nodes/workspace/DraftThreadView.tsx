import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "../../components/icons";
import { cx } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import { Input } from "../../components/ui-shadcn/input";
import { Switch } from "../../components/ui-shadcn/switch";
import { FolderPathField, formatDisplayPath } from "../chrome/FolderPathField";
import { FolderPickerDialog, normalizeFolderPath, resolveAbsFolderPath } from "../chrome/FolderPickerDialog";
import { buildQuickRoots, loadRecentFolders, makeNodeListFolders, saveRecentFolder } from "../chrome/folderPickerWiring";
import { homePath } from "../client";
import { sanitize, type AgentImage, type AgentThinkingLevel, type Checkout, type ServiceTier } from "../contract";
import { loadFilePathsSWR, normalizeFileListRoot, sharedFileListCache } from "../file-list-cache";
import { baseName, expandHome, type NodeFiles } from "../files";
import { resolveSlashCommands } from "../slash-commands";
import { ComposerDock, type ComposerSubmitPayload, type HarnessModelProvider, type HarnessSlashCommand } from "./ComposerDock";
import { findModelMetadata, loadModelPreferences, saveLastSelection, type ModelPreferences } from "./modelPreferences";
import { makesWorktrees, worktreePathFor, worktreeSlug } from "./places";
import type { SurfaceContextChip } from "./surfaceContext";

export interface DraftThreadSubmitParams {
	cwd: string;
	checkoutId?: string;
	createWorktreeBranch?: string;
	provider?: string;
	model?: string;
	thinking?: AgentThinkingLevel;
	serviceTier?: ServiceTier;
	message: string;
	images: AgentImage[];
	selfdrive?: boolean;
}

export interface DraftThreadViewProps {
	/** Stable node identifier used to scope recent custom folders in `localStorage` (falls back to `nodeName`). */
	nodeId?: string;
	nodeName: string;
	home: string;
	checkouts: readonly Checkout[];
	/** Active worktree or directory path to pre-select by default. */
	activeWorktreePath?: string;
	providers?: readonly HarnessModelProvider[];
	/** Optional preloaded file paths for `@file` autocomplete (overrides lazy `files` fetch). */
	filePaths?: readonly string[];
	/** Optional node filesystem client used to lazily load `@file` candidates for the chosen target directory. */
	files?: NodeFiles;
	/** Optional folder listing callback for custom path autocomplete and remote `FolderPickerDialog`. */
	listFolders?: (dir: string) => Promise<string[]>;
	/** Native OS directory picker callback (passed ONLY when targeting the verified local Desktop node). */
	onPickNative?: (defaultPath?: string) => Promise<string | null>;
	availableCommands?: readonly HarnessSlashCommand[];
	canManageProviders?: boolean;
	onConnectProvider?: (providerId?: string) => void;
	/** Optional escape hatch to open the custom spawn dialog (e.g. for custom session naming). */
	onOpenSpawnDialog?: () => void;
	connected?: boolean;
	/** Transparent removable surface context chips forwarded to `ComposerDock`. */
	surfaceChips?: readonly SurfaceContextChip[];
	onDismissSurfaceChip?: (id: string) => void;
	/** Compact layout for the right-docked `CompanionAgentPane`. */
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

function normalizeDirPath(path: string | undefined): string {
	if (!path) return "";
	return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function buildTargetOptions(checkouts: readonly Checkout[]): DraftTargetOption[] {
	const options: DraftTargetOption[] = [];
	for (const checkout of checkouts) {
		const checkoutName = sanitize(checkout.name || baseName(checkout.path));
		const canCreate = makesWorktrees(checkout);
		if (checkout.kind === "folder" || checkout.worktrees.length === 0) {
			options.push({
				key: `${checkout.id}:${checkout.path}`,
				checkout,
				path: checkout.path,
				checkoutName,
				isMain: true,
				canCreateWorktree: canCreate,
			});
			continue;
		}
		for (const wt of checkout.worktrees) {
			const branch = wt.branch ? sanitize(wt.branch) : wt.head?.slice(0, 7);
			options.push({
				key: `${checkout.id}:${wt.path}`,
				checkout,
				path: wt.path,
				checkoutName,
				...(branch ? { branch } : {}),
				isMain: wt.isMain,
				canCreateWorktree: canCreate,
			});
		}
	}
	return options;
}

function CheckGlyph() {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M3.5 8.4 6.6 11.4 12.5 4.6" />
		</svg>
	);
}

function ChevronGlyph() {
	return (
		<svg
			width="9"
			height="9"
			viewBox="0 0 10 10"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.4}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0 opacity-65"
		>
			<path d="M2.25 3.75 5 6.5l2.75-2.75" />
		</svg>
	);
}

export interface DraftTargetControllerOptions {
	nodeId?: string;
	nodeName: string;
	home: string;
	checkouts: readonly Checkout[];
	activeWorktreePath?: string;
	providers?: readonly HarnessModelProvider[];
	filePaths?: readonly string[];
	files?: NodeFiles;
	listFolders?: (dir: string) => Promise<string[]>;
	onPickNative?: (defaultPath?: string) => Promise<string | null>;
	connected?: boolean;
	/** When false (e.g. `ThreadTabShell` currently in live agent mode), suppresses draft SWR file-list fetches. */
	active?: boolean;
}

/**
 * Shared stateful controller for Draft Thread target directory, isolated worktree branch,
 * sticky model/thinking/tier preferences, selfdrive toggle, and SWR `@file` candidates.
 * Used identically by standalone `DraftThreadView` and unified 0-unmount `ThreadTabShell`.
 */
export function useDraftTargetController({
	nodeId,
	nodeName,
	home,
	checkouts,
	activeWorktreePath,
	providers = [],
	filePaths,
	files,
	listFolders,
	onPickNative,
	connected = true,
	active = true,
}: DraftTargetControllerOptions) {
	const targets = useMemo(() => buildTargetOptions(checkouts), [checkouts]);

	const initialTarget = useMemo(() => {
		if (activeWorktreePath) {
			const exact = targets.find((item) => item.path === activeWorktreePath);
			if (exact) return exact;
		}
		return targets[0];
	}, [activeWorktreePath, targets]);

	const recentKey = nodeId || nodeName;
	const [selectedTargetKey, setSelectedTargetKey] = useState<string | null>(() => initialTarget?.key ?? null);
	const [useCustomPath, setUseCustomPath] = useState<boolean>(() => !initialTarget);
	const [customPath, setCustomPath] = useState<string>(() => homePath(activeWorktreePath || home || "/", home));
	const [recentFolders, setRecentFolders] = useState<string[]>(() => loadRecentFolders(recentKey));
	const [createWorktree, setCreateWorktree] = useState(false);
	const [branchName, setBranchName] = useState("");
	const [menuPickerOpen, setMenuPickerOpen] = useState(false);
	const [menuPickerInitialPath, setMenuPickerInitialPath] = useState(() => resolveAbsFolderPath(activeWorktreePath || home || "/", home));
	const [menuPickerNotice, setMenuPickerNotice] = useState<string>();
	const menuNativePickingRef = useRef(false);

	const [prefs, setPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const [provider, setProvider] = useState<string | undefined>(() => prefs.lastModel?.provider);
	const [modelId, setModelId] = useState<string | undefined>(() => prefs.lastModel?.modelId);
	const [thinking, setThinking] = useState<AgentThinkingLevel>(() => prefs.lastThinking ?? "medium");
	const [serviceTier, setServiceTier] = useState<ServiceTier | undefined>(() => prefs.lastServiceTier);
	const [selfdrive, setSelfdrive] = useState(false);
	const [error, setError] = useState<string>();

	useEffect(() => {
		setRecentFolders(loadRecentFolders(recentKey));
	}, [recentKey]);

	const resolvedListFolders = useMemo(() => listFolders ?? makeNodeListFolders(files), [files, listFolders]);
	const quickRoots = useMemo(() => buildQuickRoots(checkouts, home), [checkouts, home]);
	const canBrowseFolder = Boolean(onPickNative || resolvedListFolders);

	const selectedTarget = useMemo(() => {
		if (useCustomPath) return undefined;
		if (selectedTargetKey) {
			const exact = targets.find((item) => item.key === selectedTargetKey);
			if (exact) return exact;
		}
		return initialTarget;
	}, [initialTarget, selectedTargetKey, targets, useCustomPath]);

	const isCustomMode = useCustomPath || !selectedTarget;
	const canIsolateWorktree = !isCustomMode && Boolean(selectedTarget?.canCreateWorktree);
	const isolateActive = canIsolateWorktree && createWorktree;

	const targetPathSet = useMemo(() => new Set(targets.map((item) => normalizeDirPath(item.path))), [targets]);
	const filteredRecentFolders = useMemo(
		() => recentFolders.filter((path) => !targetPathSet.has(normalizeDirPath(path))),
		[recentFolders, targetPathSet],
	);

	const [loadedFiles, setLoadedFiles] = useState<{ root: string; paths: readonly string[] } | null>(null);
	const [loadingFiles, setLoadingFiles] = useState(false);
	const [mentionRequested, setMentionRequested] = useState(false);

	const normalizedHome = useMemo(() => normalizeDirPath(home), [home]);
	const activeDirectory = useMemo(
		() => normalizeFileListRoot(isCustomMode ? customPath.trim() : selectedTarget.path, home),
		[customPath, home, isCustomMode, selectedTarget],
	);
	const isBroadRoot = !activeDirectory || activeDirectory === "/" || (normalizedHome !== "" && activeDirectory === normalizedHome);
	const shouldLoadFilePaths =
		active &&
		filePaths === undefined &&
		Boolean(files) &&
		connected &&
		!isBroadRoot &&
		(!isCustomMode || mentionRequested);

	useEffect(() => {
		if (!shouldLoadFilePaths || !files) {
			setLoadingFiles(false);
			return;
		}
		let cancelled = false;
		const cached = sharedFileListCache.peek(files, activeDirectory, { home });
		if (cached) {
			setLoadedFiles({ root: activeDirectory, paths: cached.paths });
			setLoadingFiles(false);
		} else {
			setLoadingFiles(true);
		}
		void loadFilePathsSWR(files, activeDirectory, {
			home,
			onUpdate: (freshPaths) => {
				if (!cancelled) {
					setLoadedFiles({ root: activeDirectory, paths: freshPaths });
					setLoadingFiles(false);
				}
			},
		}).then((paths) => {
			if (!cancelled) {
				setLoadedFiles({ root: activeDirectory, paths });
				setLoadingFiles(false);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [activeDirectory, files, home, shouldLoadFilePaths]);

	const resolvedFilePaths =
		filePaths ?? (shouldLoadFilePaths && loadedFiles?.root === activeDirectory ? loadedFiles.paths : []);

	const previewWorktreePath = useMemo(() => {
		if (!isolateActive || !selectedTarget) return undefined;
		return worktreePathFor(selectedTarget.checkout, branchName);
	}, [branchName, isolateActive, selectedTarget]);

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
		const matchedTarget = targets.find((item) => normalizeDirPath(item.path) === abs);
		if (matchedTarget) {
			setUseCustomPath(false);
			setSelectedTargetKey(matchedTarget.key);
			if (!matchedTarget.canCreateWorktree) setCreateWorktree(false);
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
		const currentPath = isCustomMode ? customPath : selectedTarget?.path || activeWorktreePath || home || "/";
		const startDir = resolveAbsFolderPath(currentPath, home);
		setMenuPickerNotice(undefined);
		setError(undefined);

		if (onPickNative) {
			if (menuNativePickingRef.current) return;
			menuNativePickingRef.current = true;
			try {
				const picked = await onPickNative(startDir);
				if (picked?.trim()) applyPickedFolder(picked);
			} catch (failure) {
				const message = failure instanceof Error ? failure.message : String(failure);
				if (resolvedListFolders) {
					setMenuPickerNotice(`Native picker unavailable (${message}); browsing folders on ${nodeName}.`);
					setMenuPickerInitialPath(startDir);
					setMenuPickerOpen(true);
				} else {
					setError(`Could not open folder picker: ${message}`);
				}
			} finally {
				menuNativePickingRef.current = false;
			}
			return;
		}

		if (resolvedListFolders) {
			setMenuPickerInitialPath(startDir);
			setMenuPickerOpen(true);
		}
	};

	const handleSelectModel = (
		nextProvider: string,
		nextModelId: string,
		nextServiceTier?: ServiceTier,
		nextThinking?: AgentThinkingLevel,
	) => {
		setProvider(nextProvider);
		setModelId(nextModelId);
		if (nextServiceTier) setServiceTier(nextServiceTier);
		if (nextThinking) setThinking(nextThinking);
		setPrefs((current) =>
			saveLastSelection(
				{
					provider: nextProvider,
					modelId: nextModelId,
					...(nextServiceTier ? { serviceTier: nextServiceTier } : {}),
					...(nextThinking ? { thinking: nextThinking } : {}),
				},
				current,
			),
		);
	};

	const handleThinkingChange = (nextThinking: AgentThinkingLevel) => {
		setThinking(nextThinking);
		setPrefs((current) => saveLastSelection({ thinking: nextThinking }, current));
	};

	const handleServiceTierChange = (nextTier: ServiceTier) => {
		setServiceTier(nextTier);
		setPrefs((current) => saveLastSelection({ serviceTier: nextTier }, current));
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
			resolvedCwd = expanded.length > 1 ? expanded.replace(/\/+$/, "") : expanded;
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

		const nextPrefs = saveLastSelection(
			{
				...(provider && modelId ? { provider, modelId } : {}),
				...(activeModelMeta?.reasoning !== false ? { thinking } : {}),
				...(serviceTier ? { serviceTier } : {}),
			},
			prefs,
		);
		setPrefs(nextPrefs);

		const params: DraftThreadSubmitParams = {
			cwd: resolvedCwd,
			...(checkoutId ? { checkoutId } : {}),
			...(createWorktreeBranch ? { createWorktreeBranch } : {}),
			...(provider && modelId ? { provider, model: modelId } : modelId ? { model: modelId } : {}),
			...(activeModelMeta?.reasoning !== false ? { thinking } : {}),
			...(serviceTier ? { serviceTier } : {}),
			message: payload.message,
			images: payload.images,
			...(selfdrive ? { selfdrive: true } : {}),
		};

		const saveCustomCwd =
			isCustomMode && !targetPathSet.has(normalizeDirPath(resolvedCwd)) ? resolvedCwd : undefined;
		return { params, ...(saveCustomCwd ? { saveCustomCwd } : {}) };
	};

	const recordRecentCustomCwd = (cwd: string | undefined) => {
		if (!cwd) return;
		setRecentFolders(saveRecentFolder(recentKey, cwd));
	};

	const targetTriggerLabel = isCustomMode
		? homePath(customPath.trim() || home || "/", home)
		: selectedTarget.branch
			? `${selectedTarget.checkoutName} · ${selectedTarget.branch}`
			: selectedTarget.checkoutName;

	return {
		targets,
		selectedTarget,
		isCustomMode,
		canIsolateWorktree,
		isolateActive,
		groupedByCheckout,
		filteredRecentFolders,
		activeDirectory,
		resolvedFilePaths,
		filePathsLoading: shouldLoadFilePaths && loadingFiles,
		previewWorktreePath,
		targetTriggerLabel,
		canBrowseFolder,
		resolvedListFolders,
		quickRoots,
		onPickNative,
		customPath,
		setCustomPath,
		createWorktree,
		setCreateWorktree,
		branchName,
		setBranchName,
		setUseCustomPath,
		setSelectedTargetKey,
		setMentionRequested,
		mentionRequested,
		menuPickerOpen,
		setMenuPickerOpen,
		menuPickerInitialPath,
		menuPickerNotice,
		setMenuPickerNotice,
		applyPickedFolder,
		handleMenuBrowseFolder,
		prefs,
		setPrefs,
		provider,
		modelId,
		thinking,
		serviceTier,
		selfdrive,
		setSelfdrive,
		handleSelectModel,
		handleThinkingChange,
		handleServiceTierChange,
		error,
		setError,
		buildSubmitParams,
		recordRecentCustomCwd,
	};
}

export type DraftTargetController = ReturnType<typeof useDraftTargetController>;

export interface DraftTargetHeaderProps {
	nodeName: string;
	home: string;
	controller: DraftTargetController;
	connected: boolean;
	disabled?: boolean;
	compact?: boolean;
	onOpenSpawnDialog?: () => void;
}

/** Shared target-directory & worktree header used by both `DraftThreadView` and unified `ThreadTabShell`. */
export function DraftTargetHeader({
	nodeName,
	home,
	controller,
	connected,
	disabled = false,
	compact = false,
	onOpenSpawnDialog,
}: DraftTargetHeaderProps) {
	const branchInputId = useId();
	const customPathInputId = useId();
	const worktreeToggleId = useId();
	const {
		selectedTarget,
		isCustomMode,
		canIsolateWorktree,
		isolateActive,
		groupedByCheckout,
		filteredRecentFolders,
		activeDirectory,
		previewWorktreePath,
		targetTriggerLabel,
		canBrowseFolder,
		resolvedListFolders,
		quickRoots,
		onPickNative,
		customPath,
		setCustomPath,
		createWorktree,
		setCreateWorktree,
		branchName,
		setBranchName,
		setUseCustomPath,
		setSelectedTargetKey,
		setMentionRequested,
		handleMenuBrowseFolder,
		applyPickedFolder,
		error,
		setError,
	} = controller;

	return (
		<div className="space-y-2 px-0.5">
			<h1 className="text-[18px] leading-[1.3] font-semibold tracking-[-0.015em] text-ink">New thread</h1>

			<div className="flex flex-wrap items-center gap-2 text-[12px] text-muted" data-draft-target-bar="">
				<span className="inline-flex items-center gap-1.5 text-ink" data-draft-node={nodeName}>
					<Icon name="device" size={13} className="shrink-0 text-muted" />
					<span className="font-medium">{nodeName}</span>
				</span>

				<span className="text-subtle" aria-hidden="true">
					·
				</span>

				<DropdownMenu modal={false}>
					<DropdownMenuTrigger
						type="button"
						disabled={!connected || disabled}
						aria-label={`Target directory: ${targetTriggerLabel}`}
						data-draft-worktree-picker=""
						className={cx(
							"inline-flex min-w-0 items-center gap-1.5 rounded-[4px] border border-line bg-sidebar px-2 text-[12px] text-ink outline-none select-none hover:border-line-strong hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-45",
							compact ? "h-6 max-w-full" : "h-7 max-w-[340px]",
						)}
					>
						<Icon
							name={!isCustomMode && selectedTarget?.checkout.kind === "git" ? "branch" : "folder"}
							size={12}
							className="shrink-0 text-muted"
						/>
						<span className="min-w-0 truncate font-medium">{targetTriggerLabel}</span>
						<ChevronGlyph />
					</DropdownMenuTrigger>
					<DropdownMenuContent side="bottom" align="start" sideOffset={4} className="min-w-[260px]" data-draft-worktree-menu="">
						{groupedByCheckout.map((group) => (
							<DropdownMenuGroup key={group.checkout.id}>
								<DropdownMenuLabel>{group.name}</DropdownMenuLabel>
								{group.items.map((item) => {
									const active = !isCustomMode && selectedTarget?.key === item.key;
									return (
										<DropdownMenuItem
											key={item.key}
											data-draft-worktree-option={item.path}
											onClick={() => {
												setUseCustomPath(false);
												setSelectedTargetKey(item.key);
												if (!item.canCreateWorktree) setCreateWorktree(false);
												setError(undefined);
											}}
										>
											<DropdownMenuIcon>{active ? <CheckGlyph /> : null}</DropdownMenuIcon>
											<span className={cx("shrink-0", active && "font-medium")}>{item.branch ?? baseName(item.path)}</span>
											<DropdownMenuHint className="ml-auto font-mono text-[11px]">{homePath(item.path, home)}</DropdownMenuHint>
										</DropdownMenuItem>
									);
								})}
							</DropdownMenuGroup>
						))}
						{filteredRecentFolders.length > 0 && (
							<>
								{groupedByCheckout.length > 0 && <DropdownMenuSeparator />}
								<DropdownMenuGroup>
									<DropdownMenuLabel>Recent folders</DropdownMenuLabel>
									{filteredRecentFolders.map((folderPath) => {
										const active = isCustomMode && activeDirectory === normalizeDirPath(folderPath);
										return (
											<DropdownMenuItem
												key={folderPath}
												data-draft-recent-folder-option={folderPath}
												onClick={() => {
													setUseCustomPath(true);
													setCreateWorktree(false);
													setCustomPath(formatDisplayPath(folderPath, home));
													setMentionRequested(false);
													setError(undefined);
												}}
											>
												<DropdownMenuIcon>{active ? <CheckGlyph /> : null}</DropdownMenuIcon>
												<span className={cx("shrink-0", active && "font-medium")}>{baseName(folderPath) || folderPath}</span>
												<DropdownMenuHint className="ml-auto font-mono text-[11px]">{homePath(folderPath, home)}</DropdownMenuHint>
											</DropdownMenuItem>
										);
									})}
								</DropdownMenuGroup>
							</>
						)}
						{(groupedByCheckout.length > 0 || filteredRecentFolders.length > 0) && <DropdownMenuSeparator />}
						{canBrowseFolder && (
							<DropdownMenuItem
								data-draft-browse-folder-option=""
								onClick={() => void handleMenuBrowseFolder(disabled)}
							>
								<DropdownMenuIcon>
									<Icon name="folder" size={12} className="text-muted" />
								</DropdownMenuIcon>
								<span>Browse folder…</span>
							</DropdownMenuItem>
						)}
						<DropdownMenuItem
							data-draft-custom-path-option=""
							onClick={() => {
								setUseCustomPath(true);
								setCreateWorktree(false);
								setError(undefined);
							}}
						>
							<DropdownMenuIcon>{isCustomMode ? <CheckGlyph /> : null}</DropdownMenuIcon>
							<span className={cx(isCustomMode && "font-medium")}>Custom path…</span>
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>

				{canIsolateWorktree && (
					<label
						htmlFor={worktreeToggleId}
						className="ml-1 inline-flex items-center gap-1.5 text-[12px] text-muted select-none hover:text-ink"
					>
						<Switch
							id={worktreeToggleId}
							checked={createWorktree}
							disabled={!connected || disabled}
							onCheckedChange={(checked) => {
								setCreateWorktree(checked);
								setError(undefined);
							}}
							data-draft-worktree-toggle=""
						/>
						<span>New isolated worktree</span>
					</label>
				)}

				{onOpenSpawnDialog && (
					<button
						type="button"
						disabled={!connected || disabled}
						onClick={onOpenSpawnDialog}
						className="ml-auto shrink-0 rounded-[4px] px-1.5 py-0.5 text-[11px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-45"
						data-draft-open-spawn-dialog=""
					>
						More options…
					</button>
				)}
			</div>

			{isolateActive && (
				<div
					className="flex flex-wrap items-center gap-2 rounded-[4px] border border-line bg-soft px-2.5 py-1.5"
					data-draft-branch-row=""
				>
					<label htmlFor={branchInputId} className="shrink-0 text-[12px] font-medium text-muted">
						Branch
					</label>
					<Input
						id={branchInputId}
						value={branchName}
						disabled={!connected || disabled}
						onChange={(event) => {
							setBranchName(event.target.value);
							if (error) setError(undefined);
						}}
						placeholder="feat/new-branch"
						className={cx(compact ? "h-6" : "h-7", "max-w-[260px] flex-1")}
						data-draft-branch-input=""
					/>
					{previewWorktreePath && (
						<span className="min-w-0 truncate font-mono text-[11px] text-subtle" data-draft-worktree-preview="">
							{homePath(previewWorktreePath, home)}
						</span>
					)}
				</div>
			)}

			{isCustomMode && (
				<div
					className="flex flex-wrap items-center gap-2 rounded-[4px] border border-line bg-soft px-2.5 py-1.5"
					data-draft-custom-path-row=""
				>
					<label htmlFor={customPathInputId} className="shrink-0 text-[12px] font-medium text-muted">
						Directory
					</label>
					<FolderPathField
						id={customPathInputId}
						className="min-w-0 flex-1"
						value={customPath}
						onChange={(next) => {
							setCustomPath(next);
							setMentionRequested(false);
							if (error) setError(undefined);
						}}
						onBrowseSelect={applyPickedFolder}
						home={home}
						nodeName={nodeName}
						{...(resolvedListFolders ? { listFolders: resolvedListFolders } : {})}
						quickRoots={quickRoots}
						{...(onPickNative ? { onPickNative } : {})}
						placeholder="/path/to/repo or ~/project"
						disabled={!connected || disabled}
						compact={compact}
						browseTitle={`Choose working directory on ${nodeName}`}
						browseConfirmLabel="Select Folder"
						inputProps={{ "data-draft-custom-path-input": "" }}
					/>
				</div>
			)}
		</div>
	);
}

/** Shared `FolderPickerDialog` bound to a `DraftTargetController`. */
export function DraftFolderPickerModal({
	nodeName,
	home,
	controller,
}: {
	nodeName: string;
	home: string;
	controller: DraftTargetController;
}) {
	if (!controller.resolvedListFolders) return null;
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
			onSelect={(selectedAbsPath) => {
				controller.setMenuPickerOpen(false);
				controller.setMenuPickerNotice(undefined);
				controller.applyPickedFolder(selectedAbsPath);
			}}
			onCancel={() => {
				controller.setMenuPickerOpen(false);
				controller.setMenuPickerNotice(undefined);
			}}
		/>
	);
}

/**
 * Zero-modal New Thread canvas (`DESIGN.workspace.md`):
 * - Quiet centered heading ("New thread") with inline node + Checkout/Worktree target bar
 * - Optional "New isolated worktree" toggle + branch input for git checkouts, plus "Browse folder…", recent folders, and "Custom path…"
 * - Immediately focused `ComposerDock` pre-filled with sticky `(provider, model, thinking)` preferences
 */
export function DraftThreadView({
	nodeId,
	nodeName,
	home,
	checkouts,
	activeWorktreePath,
	providers = [],
	filePaths,
	files,
	listFolders,
	onPickNative,
	availableCommands = [],
	canManageProviders = false,
	onConnectProvider,
	onOpenSpawnDialog,
	connected = true,
	surfaceChips,
	onDismissSurfaceChip,
	compact = false,
	onSubmitDraft,
	className,
}: DraftThreadViewProps) {
	const controller = useDraftTargetController({
		nodeId,
		nodeName,
		home,
		checkouts,
		activeWorktreePath,
		providers,
		filePaths,
		files,
		listFolders,
		onPickNative,
		connected,
		active: true,
	});
	const [submitting, setSubmitting] = useState(false);
	const resolvedCommands = useMemo(() => resolveSlashCommands("agent", availableCommands), [availableCommands]);

	const handleSubmit = async (payload: ComposerSubmitPayload) => {
		const { params, saveCustomCwd } = controller.buildSubmitParams(payload);
		setSubmitting(true);
		try {
			await onSubmitDraft(params);
			controller.recordRecentCustomCwd(saveCustomCwd);
		} catch (failure) {
			const message = failure instanceof Error ? failure.message : String(failure);
			controller.setError(message);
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
			<div className={cx("mx-auto flex w-full flex-col gap-3", !compact && "max-w-[780px]")}>
				<DraftTargetHeader
					nodeName={nodeName}
					home={home}
					controller={controller}
					connected={connected}
					disabled={submitting}
					compact={compact}
					onOpenSpawnDialog={onOpenSpawnDialog}
				/>

				<ComposerDock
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
					selfdrive={controller.selfdrive}
					onToggleSelfdrive={controller.setSelfdrive}
					filePaths={controller.resolvedFilePaths}
					filePathsLoading={controller.filePathsLoading}
					onValueChange={(nextValue) => {
						const hasMention = /(?:^|\s)@/.test(nextValue);
						if (hasMention !== controller.mentionRequested) controller.setMentionRequested(hasMention);
					}}
					availableCommands={resolvedCommands}
					{...(surfaceChips ? { surfaceChips } : {})}
					{...(onDismissSurfaceChip ? { onDismissSurfaceChip } : {})}
					sending={submitting}
					disabled={!connected}
					autoFocus={!compact}
					error={controller.error}
					placeholder={
						submitting
							? "Starting thread…"
							: compact
								? "Ask anything…"
								: "Ask anything, @ to mention files, / for commands…"
					}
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
