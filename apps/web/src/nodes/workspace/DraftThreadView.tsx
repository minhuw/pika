import { useEffect, useId, useMemo, useState } from "react";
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
import { homePath } from "../client";
import { sanitize, type AgentImage, type AgentThinkingLevel, type Checkout, type ServiceTier } from "../contract";
import { baseName, expandHome, type NodeFiles } from "../files";
import { loadFilePathsCached } from "./AgentThreadView";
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

interface WorktreeTargetOption {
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

function buildTargetOptions(checkouts: readonly Checkout[]): WorktreeTargetOption[] {
	const options: WorktreeTargetOption[] = [];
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

/**
 * Zero-modal New Thread canvas (`DESIGN.workspace.md`):
 * - Quiet centered heading ("New thread") with inline node + Checkout/Worktree target bar
 * - Optional "New isolated worktree" toggle + branch input for git checkouts, plus "Custom path…" escape hatch
 * - Immediately focused `ComposerDock` pre-filled with sticky `(provider, model, thinking)` preferences
 */
export function DraftThreadView({
	nodeName,
	home,
	checkouts,
	activeWorktreePath,
	providers = [],
	filePaths,
	files,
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
	const targets = useMemo(() => buildTargetOptions(checkouts), [checkouts]);

	const initialTarget = useMemo(() => {
		if (activeWorktreePath) {
			const exact = targets.find((item) => item.path === activeWorktreePath);
			if (exact) return exact;
		}
		return targets[0];
	}, [activeWorktreePath, targets]);

	const [selectedTargetKey, setSelectedTargetKey] = useState<string | null>(() => initialTarget?.key ?? null);
	const [useCustomPath, setUseCustomPath] = useState<boolean>(() => !initialTarget);
	const [customPath, setCustomPath] = useState<string>(() => activeWorktreePath || home || "/");
	const [createWorktree, setCreateWorktree] = useState(false);
	const [branchName, setBranchName] = useState("");

	const [prefs, setPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const [provider, setProvider] = useState<string | undefined>(() => prefs.lastModel?.provider);
	const [modelId, setModelId] = useState<string | undefined>(() => prefs.lastModel?.modelId);
	const [thinking, setThinking] = useState<AgentThinkingLevel>(() => prefs.lastThinking ?? "medium");
	const [serviceTier, setServiceTier] = useState<ServiceTier | undefined>(() => prefs.lastServiceTier);
	const [selfdrive, setSelfdrive] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string>();

	const branchInputId = useId();
	const customPathInputId = useId();
	const worktreeToggleId = useId();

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

	const [loadedFiles, setLoadedFiles] = useState<{ root: string; paths: string[] } | null>(null);
	const [mentionRequested, setMentionRequested] = useState(false);

	const normalizedHome = useMemo(() => normalizeDirPath(home), [home]);
	const activeDirectory = useMemo(
		() => normalizeDirPath(isCustomMode ? expandHome(customPath.trim(), home) : selectedTarget.path),
		[customPath, home, isCustomMode, selectedTarget],
	);
	const isBroadRoot = !activeDirectory || activeDirectory === "/" || (normalizedHome !== "" && activeDirectory === normalizedHome);
	const shouldLoadFilePaths =
		filePaths === undefined &&
		Boolean(files) &&
		connected &&
		!isBroadRoot &&
		(!isCustomMode || mentionRequested);

	useEffect(() => {
		if (!shouldLoadFilePaths || !files) return;
		let cancelled = false;
		void loadFilePathsCached(files, activeDirectory).then((paths) => {
			if (!cancelled) setLoadedFiles({ root: activeDirectory, paths });
		});
		return () => {
			cancelled = true;
		};
	}, [activeDirectory, files, shouldLoadFilePaths]);
	const resolvedFilePaths =
		filePaths ?? (shouldLoadFilePaths && loadedFiles?.root === activeDirectory ? loadedFiles.paths : []);

	const previewWorktreePath = useMemo(() => {
		if (!isolateActive || !selectedTarget) return undefined;
		return worktreePathFor(selectedTarget.checkout, branchName);
	}, [branchName, isolateActive, selectedTarget]);

	const groupedByCheckout = useMemo(() => {
		const groups: Array<{ checkout: Checkout; name: string; items: WorktreeTargetOption[] }> = [];
		const map = new Map<string, { checkout: Checkout; name: string; items: WorktreeTargetOption[] }>();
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

	const handleSelectModel = (nextProvider: string, nextModelId: string) => {
		setProvider(nextProvider);
		setModelId(nextModelId);
		setPrefs((current) => saveLastSelection({ provider: nextProvider, modelId: nextModelId }, current));
	};

	const handleThinkingChange = (nextThinking: AgentThinkingLevel) => {
		setThinking(nextThinking);
		setPrefs((current) => saveLastSelection({ thinking: nextThinking }, current));
	};

	const handleServiceTierChange = (nextTier: ServiceTier) => {
		setServiceTier(nextTier);
		setPrefs((current) => saveLastSelection({ serviceTier: nextTier }, current));
	};

	const handleSubmit = async (payload: ComposerSubmitPayload) => {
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

		setSubmitting(true);
		try {
			await onSubmitDraft(params);
		} catch (failure) {
			const message = failure instanceof Error ? failure.message : String(failure);
			setError(message);
			throw failure;
		} finally {
			setSubmitting(false);
		}
	};

	const targetTriggerLabel = isCustomMode
		? homePath(customPath.trim() || home || "/", home)
		: selectedTarget.branch
			? `${selectedTarget.checkoutName} · ${selectedTarget.branch}`
			: selectedTarget.checkoutName;

	return (
		<div
			className={cx(
				"flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-[var(--ws-inset,var(--color-page))] text-ink",
				compact ? "justify-end px-3 py-3" : "items-center justify-center px-5 py-8",
				className,
			)}
			data-draft-thread=""
		>
			<div className={cx("mx-auto flex w-full flex-col gap-3", !compact && "max-w-[680px]")}>
				<div className="space-y-2 px-0.5">
					<h1 className="text-[18px] leading-[1.3] font-semibold tracking-[-0.015em] text-ink">New thread</h1>

					<div className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted" data-draft-target-bar="">
						<span className="inline-flex items-center gap-1.5 text-ink" data-draft-node={nodeName}>
							<Icon name="device" size={13} className="shrink-0 text-muted" />
							<span className="font-medium">{nodeName}</span>
						</span>

						<span className="text-subtle" aria-hidden="true">
							·
						</span>

						<DropdownMenu>
							<DropdownMenuTrigger
								type="button"
								disabled={!connected || submitting}
								aria-label={`Target directory: ${targetTriggerLabel}`}
								data-draft-worktree-picker=""
								className="inline-flex h-[26px] max-w-[340px] items-center gap-1.5 rounded-[4px] border border-line bg-sidebar px-2 text-[12px] text-ink outline-none select-none hover:border-line-strong hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-45"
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
								{groupedByCheckout.length > 0 && <DropdownMenuSeparator />}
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
									disabled={!connected || submitting}
									onCheckedChange={(checked) => {
										setCreateWorktree(checked);
										setError(undefined);
									}}
									data-draft-worktree-toggle=""
								/>
								<span>New isolated worktree</span>
							</label>
						)}
					</div>

					{isolateActive && (
						<div
							className="flex flex-wrap items-center gap-2 rounded-[6px] border border-line bg-sidebar/60 px-2.5 py-2"
							data-draft-branch-row=""
						>
							<label htmlFor={branchInputId} className="shrink-0 text-[12px] font-medium text-muted">
								Branch
							</label>
							<Input
								id={branchInputId}
								value={branchName}
								disabled={!connected || submitting}
								onChange={(event) => {
									setBranchName(event.target.value);
									if (error) setError(undefined);
								}}
								placeholder="feat/new-branch"
								className="h-[26px] max-w-[260px] flex-1"
								data-draft-branch-input=""
							/>
							{previewWorktreePath && (
								<span className="min-w-0 truncate font-mono text-[11.5px] text-subtle" data-draft-worktree-preview="">
									{homePath(previewWorktreePath, home)}
								</span>
							)}
						</div>
					)}

					{isCustomMode && (
						<div
							className="flex flex-wrap items-center gap-2 rounded-[6px] border border-line bg-sidebar/60 px-2.5 py-2"
							data-draft-custom-path-row=""
						>
							<label htmlFor={customPathInputId} className="shrink-0 text-[12px] font-medium text-muted">
								Directory
							</label>
							<Input
								id={customPathInputId}
								value={customPath}
								disabled={!connected || submitting}
								onChange={(event) => {
									setCustomPath(event.target.value);
									setMentionRequested(false);
									if (error) setError(undefined);
								}}
								placeholder="/path/to/repo or ~/project"
								className="h-[26px] flex-1"
								data-draft-custom-path-input=""
							/>
							{onOpenSpawnDialog && (
								<button
									type="button"
									disabled={!connected || submitting}
									onClick={onOpenSpawnDialog}
									className="shrink-0 rounded-[4px] px-1.5 py-0.5 text-[11.5px] text-muted hover:bg-hover hover:text-ink disabled:opacity-45"
									data-draft-open-spawn-dialog=""
								>
									More options…
								</button>
							)}
						</div>
					)}
				</div>

				<ComposerDock
					providers={providers}
					provider={provider}
					modelId={modelId}
					onSelectModel={handleSelectModel}
					canManageProviders={canManageProviders}
					onConnectProvider={onConnectProvider}
					thinking={thinking}
					onThinkingChange={handleThinkingChange}
					{...(serviceTier ? { serviceTier } : {})}
					onChangeServiceTier={handleServiceTierChange}
					selfdrive={selfdrive}
					onToggleSelfdrive={setSelfdrive}
					filePaths={resolvedFilePaths}
					onValueChange={(nextValue) => {
						const hasMention = /(?:^|\s)@/.test(nextValue);
						if (hasMention !== mentionRequested) setMentionRequested(hasMention);
					}}
					availableCommands={availableCommands}
					{...(surfaceChips ? { surfaceChips } : {})}
					{...(onDismissSurfaceChip ? { onDismissSurfaceChip } : {})}
					sending={submitting}
					disabled={!connected}
					autoFocus={!compact}
					error={error}
					placeholder={submitting ? "Starting thread…" : compact ? "Ask anything…" : "What would you like to work on?"}
					onSubmit={handleSubmit}
					modelPreferences={prefs}
					onModelPreferencesChange={setPrefs}
					compact={compact}
					{...(compact ? { className: "max-w-none" } : {})}
				/>
			</div>
		</div>
	);
}
