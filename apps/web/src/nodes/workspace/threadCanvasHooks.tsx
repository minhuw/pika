import {
	type Dispatch,
	type KeyboardEvent as ReactKeyboardEvent,
	type RefObject,
	type SetStateAction,
	useCallback,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	createWorkspaceFileIndex,
	createWorkspaceRecentIndex,
	resolveWorkspaceFile,
	type WorkspaceRecentFileIndex,
} from "../../components/FileTypeIcon";
import { Button, cn, Pressable } from "../../components/ui";
import { type AgentThreadState, type OptimisticUserPrompt, PREWARM_DEBOUNCE_MS, reconcileOptimisticPromptsWithEntries } from "../client";
import {
	type AgentAttachEntry,
	type AgentCommand,
	type AgentInfo,
	type AgentKind,
	type AgentOrchestrationCommand,
	type AgentRunState,
	type AgentThinkingLevel,
	sanitize,
} from "../contract";
import { loadFilePathsSWR, normalizeFileListRoot, sharedFileListCache } from "../file-list-cache";
import type { NodeFiles } from "../files";
import { type AgentMutationMeta, EMPTY_AGENT_MUTATION_META } from "../optimistic-ledger";
import { resolveSlashCommands } from "../slash-commands";
import type { ComposerDockHandle, ComposerDockProps, ComposerSent, ComposerSubmitPayload, HarnessSlashCommand } from "./ComposerDock";
import { isBotControlledAgent, resolveTurnRunState } from "./cloudCollaboration";
import type { FloatingHighlightsCardProps } from "./FloatingHighlightsCard";
import { useHudTelemetry } from "./hud/HudTelemetryContext";
import { isServiceTier, type ServiceTier } from "./hud/types";
import {
	loadDefaultLanguage,
	loadModelPreferences,
	type ModelPreferences,
	saveLastSelection,
	subscribeDefaultLanguage,
} from "./modelPreferences";
import type { OrchestrationSelection } from "./orchestration";
import { buildLanguageSwitchCommand, resolveSessionLanguage } from "./sessionLanguage";
import { WorkingRing } from "./status";
import { useDelayedPending } from "./useDelayedPending";
import { useLoadMoreScrollAnchor, useStickyScroll } from "./useStickyScroll";

export type ComposerTelemetryProp = ComposerDockProps extends { telemetry?: infer T } ? Exclude<T, undefined> : Record<string, unknown>;
export type ComposerServiceTierProp = ComposerDockProps extends { serviceTier?: infer T }
	? Exclude<T, undefined>
	: "standard" | "fast" | "flex";
export type HighlightsChatroomsProp = FloatingHighlightsCardProps extends { chatrooms?: infer T }
	? Exclude<T, undefined>
	: readonly Record<string, unknown>[];

export const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
export const isAgentRunningState = (runState: AgentRunState): boolean =>
	runState === "running" || runState === "waiting_approval" || runState === "queued";
export { isBotControlledAgent };
export const prefersReducedMotion = (): boolean =>
	typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const EMPTY_FILE_PATHS: readonly string[] = [];

export function useWorkspaceFilePaths(opts: {
	files?: NodeFiles;
	root?: string;
	home: string;
	enabled: boolean;
	preloaded?: readonly string[];
	requireEnabledForPaths?: boolean;
}) {
	const { files, root, home, enabled, preloaded, requireEnabledForPaths = false } = opts;
	const [loaded, setLoaded] = useState<{ root: string; paths: readonly string[] } | null>(null);
	const [loading, setLoading] = useState(false);

	const normalizedRoot = useMemo(() => (root ? normalizeFileListRoot(root, home) : ""), [root, home]);
	const shouldLoad = enabled && preloaded === undefined && Boolean(files) && Boolean(normalizedRoot);

	useEffect(() => {
		if (!shouldLoad || !files) {
			setLoading(false);
			return;
		}
		let cancelled = false;
		const cached = sharedFileListCache.peek(files, normalizedRoot, { home });
		if (cached) {
			setLoaded({ root: normalizedRoot, paths: cached.paths });
			setLoading(false);
		} else {
			setLoading(true);
		}
		const commit = (paths: readonly string[]) => {
			if (!cancelled) {
				setLoaded({ root: normalizedRoot, paths });
				setLoading(false);
			}
		};
		void loadFilePathsSWR(files, normalizedRoot, { home, onUpdate: commit }).then(commit);
		return () => {
			cancelled = true;
		};
	}, [files, home, normalizedRoot, shouldLoad]);

	return {
		normalizedRoot,
		filePaths: preloaded ?? ((!requireEnabledForPaths || shouldLoad) && loaded?.root === normalizedRoot ? loaded.paths : EMPTY_FILE_PATHS),
		loading: shouldLoad && loading,
	};
}

/**
 * Memoizes the O(F) repository file index strictly on `(enabled, root, filePaths)` and exposes a stable
 * ref-backed resolver closure so `MarkdownFileResolverContext` consumers never re-render when `recentFilePaths`
 * or `ChangesStore` updates.
 */
export function useWorkspaceFileResolver(
	enabled: boolean,
	root: string | undefined,
	filePaths: readonly string[],
	recentFilePaths?: readonly string[],
): ((rawPath: string) => string | undefined) | undefined {
	const repoIndex = useMemo(() => (enabled ? createWorkspaceFileIndex(root, filePaths) : undefined), [enabled, root, filePaths]);
	const recentIndex = useMemo(
		() =>
			repoIndex && recentFilePaths && recentFilePaths.length > 0
				? createWorkspaceRecentIndex(repoIndex.normRoot, recentFilePaths)
				: undefined,
		[repoIndex, recentFilePaths],
	);
	const recentIndexRef = useRef<WorkspaceRecentFileIndex | undefined>(recentIndex);
	useLayoutEffect(() => {
		recentIndexRef.current = recentIndex;
	}, [recentIndex]);

	return useMemo(() => {
		if (!repoIndex) return undefined;
		return (rawPath: string) => resolveWorkspaceFile(repoIndex, rawPath, recentIndexRef.current);
	}, [repoIndex]);
}

export function usePrewarmOnDraft(opts: {
	canPrewarm: boolean;
	disabled: boolean;
	hasDraft: boolean;
	scopeKey?: string;
	onPrewarm?: () => void;
}): () => void {
	const { canPrewarm, disabled, hasDraft, scopeKey, onPrewarm } = opts;
	const firePrewarm = useEffectEvent(() => onPrewarm?.());
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const prevHasDraftRef = useRef(false);
	const prevScopeRef = useRef(scopeKey);

	const cancel = useCallback(() => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	}, []);

	useEffect(() => {
		if (prevScopeRef.current !== scopeKey) {
			prevScopeRef.current = scopeKey;
			cancel();
			prevHasDraftRef.current = hasDraft;
			return;
		}
		const wasNonEmpty = prevHasDraftRef.current;
		prevHasDraftRef.current = hasDraft;
		if (!canPrewarm || disabled || !onPrewarm || !hasDraft) return cancel();
		if (!wasNonEmpty && timerRef.current === null) {
			timerRef.current = setTimeout(() => {
				timerRef.current = null;
				firePrewarm();
			}, PREWARM_DEBOUNCE_MS);
		}
	}, [canPrewarm, cancel, disabled, hasDraft, onPrewarm, scopeKey]);

	useEffect(() => cancel, [cancel]);
	return cancel;
}

export function useHoverTimers() {
	const openRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const closeRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const clearSlot = (ref: RefObject<ReturnType<typeof setTimeout> | null>) => {
		if (ref.current !== null) {
			clearTimeout(ref.current);
			ref.current = null;
		}
	};
	const armSlot = (ref: RefObject<ReturnType<typeof setTimeout> | null>, delayMs: number, fn: () => void) => {
		clearSlot(ref);
		ref.current = setTimeout(() => {
			ref.current = null;
			fn();
		}, delayMs);
	};
	const cancelOpen = useCallback(() => clearSlot(openRef), []);
	const cancelClose = useCallback(() => clearSlot(closeRef), []);
	const scheduleOpen = useCallback((ms: number, fn: () => void) => armSlot(openRef, ms, fn), []);
	const scheduleClose = useCallback((ms: number, fn: () => void) => armSlot(closeRef, ms, fn), []);
	useEffect(
		() => () => {
			clearSlot(openRef);
			clearSlot(closeRef);
		},
		[],
	);
	return { cancelOpen, cancelClose, scheduleOpen, scheduleClose };
}

export function useAttachLifecycle(opts: {
	nodeId?: string;
	agentId?: string;
	connected: boolean;
	onAttach: (nodeId: string, agentId: string) => void;
	onDetach: (nodeId: string, agentId: string) => void;
}) {
	const { nodeId, agentId, connected, onAttach, onDetach } = opts;
	const attach = useEffectEvent((n: string, id: string) => onAttach(n, id));
	const detach = useEffectEvent((n: string, id: string) => onDetach(n, id));
	useEffect(() => {
		if (!connected || !nodeId || !agentId) return;
		attach(nodeId, agentId);
		return () => detach(nodeId, agentId);
	}, [agentId, connected, nodeId]);
}

export function useTranscriptEntryLoaders(opts: {
	firstEntryId?: string;
	onLoadMore?: (beforeEntryId: string) => Promise<void>;
	onReadEntry?: (entryId: string) => Promise<string>;
	onError?: (message: string | undefined) => void;
}) {
	const { firstEntryId, onLoadMore, onReadEntry, onError } = opts;
	const [loadingMore, setLoadingMore] = useState(false);
	const [loadingEntries, setLoadingEntries] = useState<ReadonlySet<string>>(() => new Set());
	const showLoadingMore = useDelayedPending(loadingMore);

	const handleLoadMore = async () => {
		if (!onLoadMore || !firstEntryId || loadingMore) return;
		setLoadingMore(true);
		onError?.(undefined);
		try {
			await onLoadMore(firstEntryId);
		} catch (failure) {
			onError?.(errorMessage(failure));
		} finally {
			setLoadingMore(false);
		}
	};

	const handleReadEntry = useCallback(
		async (entryId: string, readOpts?: { silent?: boolean }) => {
			if (!onReadEntry) return;
			let alreadyLoading = false;
			setLoadingEntries((prev) => {
				if (prev.has(entryId)) {
					alreadyLoading = true;
					return prev;
				}
				return new Set(prev).add(entryId);
			});
			if (alreadyLoading) return;
			try {
				await onReadEntry(entryId);
			} catch (failure) {
				if (!readOpts?.silent) onError?.(errorMessage(failure));
			} finally {
				setLoadingEntries((prev) => {
					const next = new Set(prev);
					next.delete(entryId);
					return next;
				});
			}
		},
		[onError, onReadEntry],
	);

	const handleReadEntryAction = useMemo(
		() => (onReadEntry ? (id: string, readOpts?: { silent?: boolean }) => void handleReadEntry(id, readOpts) : undefined),
		[handleReadEntry, onReadEntry],
	);
	return { loadingMore, showLoadingMore, loadingEntries, handleLoadMore, handleReadEntryAction };
}

export function useTranscriptScrollSync(opts: {
	scrollRef: RefObject<HTMLDivElement | null>;
	contentRef: RefObject<HTMLDivElement | null>;
	threadKey: string | null;
	anchorThreadKey: string | null;
	firstEntryId: string | null;
	entryCount: number;
	itemCount: number;
	enabled: boolean;
	scrollPinTrigger?: number;
}) {
	const { scrollRef, contentRef, threadKey, anchorThreadKey, firstEntryId, entryCount, itemCount, enabled, scrollPinTrigger = 0 } = opts;
	useLoadMoreScrollAnchor(scrollRef, firstEntryId, entryCount, anchorThreadKey);
	const sticky = useStickyScroll({ scrollRef, contentRef, threadKey, enabled });

	const prevPinTriggerRef = useRef(scrollPinTrigger);
	useEffect(() => {
		if (scrollPinTrigger !== prevPinTriggerRef.current) {
			prevPinTriggerRef.current = scrollPinTrigger;
			sticky.onContentMutate({ forcePin: true });
		}
	}, [scrollPinTrigger, sticky]);

	const prevTranscriptRef = useRef<{ key: string | null; count: number }>({ key: null, count: 0 });
	useEffect(() => {
		if (prevTranscriptRef.current.key === anchorThreadKey && itemCount > prevTranscriptRef.current.count) sticky.onContentMutate();
		prevTranscriptRef.current = { key: anchorThreadKey, count: itemCount };
	}, [anchorThreadKey, itemCount, sticky]);

	return { ...sticky, handleStreamMutate: useCallback(() => sticky.onContentMutate(), [sticky]) };
}

export function useReconciledOptimisticPrompts(opts: {
	agentId?: string;
	entries: readonly AgentAttachEntry[];
	storePrompts?: readonly OptimisticUserPrompt[];
	storeOwnedOptimistic: boolean;
}) {
	const { agentId, entries, storePrompts, storeOwnedOptimistic } = opts;
	const [localOptimisticPrompts, setLocalOptimisticPrompts] = useState<OptimisticUserPrompt[]>([]);
	const usesStoreOptimistic = storePrompts !== undefined || storeOwnedOptimistic;
	const activeSource = usesStoreOptimistic ? (storePrompts ?? []) : localOptimisticPrompts;

	const visibleOptimisticPrompts = useMemo(
		() => (agentId ? reconcileOptimisticPromptsWithEntries(activeSource, agentId, entries).remaining : []),
		[activeSource, agentId, entries],
	);

	useEffect(() => {
		if (!usesStoreOptimistic && localOptimisticPrompts.length > 0 && visibleOptimisticPrompts.length < localOptimisticPrompts.length) {
			setLocalOptimisticPrompts(visibleOptimisticPrompts);
		}
	}, [localOptimisticPrompts.length, usesStoreOptimistic, visibleOptimisticPrompts]);

	return { usesStoreOptimistic, visibleOptimisticPrompts, setLocalOptimisticPrompts };
}

export function applyModelSelectionCommand(opts: {
	nextProvider: string;
	nextModelId: string;
	currentServiceTier?: ServiceTier;
	nextServiceTier?: ServiceTier;
	nextThinking?: AgentThinkingLevel;
	setModelPrefs: Dispatch<SetStateAction<ModelPreferences>>;
	runCmd: (command: AgentCommand) => Promise<void>;
}) {
	const { nextProvider, nextModelId, currentServiceTier, nextServiceTier, nextThinking, setModelPrefs, runCmd } = opts;
	const includeTier = nextServiceTier !== undefined && nextServiceTier !== (currentServiceTier ?? "standard");
	setModelPrefs((cur) =>
		saveLastSelection(
			{
				provider: nextProvider,
				modelId: nextModelId,
				...(includeTier ? { serviceTier: nextServiceTier } : {}),
				...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
			},
			cur,
		),
	);
	void runCmd({
		type: "set_model",
		provider: nextProvider,
		modelId: nextModelId,
		...(includeTier ? { serviceTier: nextServiceTier } : {}),
		...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
	});
}

export function useResolvedAgentHud(opts: {
	active?: boolean;
	agent?: AgentInfo;
	thread?: AgentThreadState;
	telemetry?: ComposerTelemetryProp;
	serviceTier?: ComposerServiceTierProp;
	onChangeServiceTier?: (tier: ComposerServiceTierProp) => void | Promise<void>;
	chatrooms?: HighlightsChatroomsProp;
	onSelectChatroom?: (room: string) => void;
	onOpenMemory?: (scopeKey?: string) => void;
}) {
	const { active = true, agent, telemetry, serviceTier, onChangeServiceTier, chatrooms, onSelectChatroom, onOpenMemory } = opts;
	const hudCtx = useHudTelemetry();

	const resolvedTelemetry = active ? (telemetry ?? hudCtx?.telemetry ?? agent?.telemetry) : undefined;
	const resolvedServiceTier = active
		? (serviceTier ?? hudCtx?.serviceTier ?? (isServiceTier(agent?.serviceTier) ? agent.serviceTier : undefined))
		: undefined;
	const resolvedOnChangeServiceTier = active ? (onChangeServiceTier ?? hudCtx?.onChangeServiceTier) : undefined;
	const resolvedChatrooms =
		chatrooms ??
		hudCtx?.chatrooms ??
		(resolvedTelemetry && typeof resolvedTelemetry === "object" && "chatrooms" in resolvedTelemetry
			? (resolvedTelemetry as { chatrooms?: HighlightsChatroomsProp }).chatrooms
			: undefined);
	const resolvedOnSelectChatroom = onSelectChatroom ?? hudCtx?.onSelectChatroom;
	const resolvedOnOpenMemory = onOpenMemory ?? hudCtx?.onOpenMemory;
	const highlightsHudProps = {
		...(resolvedChatrooms !== undefined ? { chatrooms: resolvedChatrooms } : {}),
		...(resolvedOnSelectChatroom ? { onSelectChatroom: resolvedOnSelectChatroom } : {}),
		...(resolvedOnOpenMemory ? { onOpenMemory: resolvedOnOpenMemory } : {}),
	} as unknown as Partial<FloatingHighlightsCardProps>;

	return { resolvedTelemetry, resolvedServiceTier, resolvedOnChangeServiceTier, highlightsHudProps };
}

export interface AgentThreadControllerOpts {
	active?: boolean;
	resetDraftOnSwitch?: boolean;
	node: string;
	home: string;
	agent?: AgentInfo;
	thread?: AgentThreadState;
	connected: boolean;
	filePaths?: readonly string[];
	files?: NodeFiles;
	changedFileItems?: readonly { path: string }[];
	highlightsOpen?: boolean;
	onOpenHighlights?: () => void;
	onCloseHighlights?: () => void;
	onCommand: (agentId: string, command: AgentCommand) => Promise<void>;
	onPrewarm?: (agentId: string) => void;
	telemetry?: ComposerTelemetryProp;
	serviceTier?: ComposerServiceTierProp;
	onChangeServiceTier?: (tier: ComposerServiceTierProp) => void | Promise<void>;
	chatrooms?: HighlightsChatroomsProp;
	onSelectChatroom?: (room: string) => void;
	availableCommands?: readonly HarnessSlashCommand[];
	learnedCommands?: readonly HarnessSlashCommand[];
	slashCommandKind?: AgentKind;
	enableFilePaths?: boolean;
	mutationMeta?: AgentMutationMeta;
	storeOwnedOptimistic?: boolean;
	composerRef?: RefObject<ComposerDockHandle | null>;
}

export function useDraftLanguage(): [string | undefined, (next: string | undefined) => void] {
	const [state, setState] = useState<{ overridden: boolean; value: string | undefined }>(() => ({
		overridden: false,
		value: loadDefaultLanguage(),
	}));
	useEffect(
		() =>
			subscribeDefaultLanguage((next) => {
				setState((cur) => (cur.overridden ? cur : { overridden: false, value: next }));
			}),
		[],
	);
	const setLanguage = useCallback((next: string | undefined) => {
		setState({ overridden: true, value: next });
	}, []);
	return [state.overridden ? state.value : loadDefaultLanguage(), setLanguage];
}

export function useAgentThreadController(opts: AgentThreadControllerOpts) {
	const {
		active = true,
		resetDraftOnSwitch = false,
		node,
		home,
		agent,
		thread,
		connected,
		filePaths,
		files,
		changedFileItems,
		highlightsOpen,
		onOpenHighlights,
		onCloseHighlights,
		onCommand,
		onPrewarm,
		telemetry,
		serviceTier,
		onChangeServiceTier,
		chatrooms,
		onSelectChatroom,
		availableCommands,
		learnedCommands,
		slashCommandKind = "agent",
		enableFilePaths = true,
		mutationMeta,
		storeOwnedOptimistic = false,
		composerRef,
	} = opts;
	const agentId = active ? agent?.agentId : undefined;
	const [commandError, setCommandError] = useState<string>();
	const [scrollPinTrigger, setScrollPinTrigger] = useState(0);
	const [modelPrefs, setModelPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const [localHighlightsOpen, setLocalHighlightsOpen] = useState(false);
	const [inspectedDescendant, setInspectedDescendant] = useState<OrchestrationSelection | null>(null);
	const effectiveHighlightsOpen = highlightsOpen ?? localHighlightsOpen;
	const previousHighlightsOpenRef = useRef(effectiveHighlightsOpen);
	const [optimisticLanguage, setOptimisticLanguage] = useState<{
		agentId: string;
		baselineCount: number;
		value: string | undefined;
	} | null>(null);
	const prevAgentIdRef = useRef<string | undefined>(agentId);
	const localOptSeqRef = useRef(0);

	const entries = thread?.entries ?? [];
	const { usesStoreOptimistic, visibleOptimisticPrompts, setLocalOptimisticPrompts } = useReconciledOptimisticPrompts({
		agentId,
		entries,
		storePrompts: thread?.optimisticPrompts,
		storeOwnedOptimistic,
	});

	useEffect(() => {
		if (prevAgentIdRef.current !== agentId) {
			prevAgentIdRef.current = agentId;
			if (resetDraftOnSwitch || agentId) {
				setCommandError(undefined);
				setLocalOptimisticPrompts([]);
				if (resetDraftOnSwitch) composerRef?.current?.clearDraft();
				setInspectedDescendant(null);
				setModelPrefs(loadModelPreferences());
			}
		}
	}, [agentId, composerRef, resetDraftOnSwitch, setLocalOptimisticPrompts]);

	// The overview rail and a descendant detail share one right slot: toggling highlights closes any open descendant.
	useEffect(() => {
		if (previousHighlightsOpenRef.current === effectiveHighlightsOpen) return;
		previousHighlightsOpenRef.current = effectiveHighlightsOpen;
		setInspectedDescendant(null);
	}, [effectiveHighlightsOpen]);

	const { filePaths: resolvedAgentFilePaths, loading: agentFilesLoading } = useWorkspaceFilePaths({
		files,
		root: active ? agent?.cwd : undefined,
		home,
		enabled: enableFilePaths && active && connected,
		preloaded: enableFilePaths ? filePaths : EMPTY_FILE_PATHS,
	});

	const runCmd = useCallback(
		async (command: AgentCommand) => {
			if (!agentId) return;
			setCommandError(undefined);
			try {
				await onCommand(agentId, command);
			} catch (failure) {
				setCommandError(errorMessage(failure));
			}
		},
		[agentId, onCommand],
	);

	const languageState = useMemo(() => resolveSessionLanguage(entries), [entries]);
	const activeOptimisticLanguage =
		optimisticLanguage && optimisticLanguage.agentId === agentId && optimisticLanguage.baselineCount === entries.length
			? optimisticLanguage
			: null;
	const responseLanguage = activeOptimisticLanguage ? activeOptimisticLanguage.value : languageState.active;

	const handleSelectLanguage = useCallback(
		async (next: string | undefined) => {
			if (!agentId) return;
			const effectiveState = activeOptimisticLanguage
				? {
						...languageState,
						...(activeOptimisticLanguage.value ? { active: activeOptimisticLanguage.value } : { active: undefined }),
						switched:
							activeOptimisticLanguage.value !== undefined &&
							activeOptimisticLanguage.value.toLowerCase() !== (languageState.base ?? "").toLowerCase(),
					}
				: languageState;
			const cmd = buildLanguageSwitchCommand(next, effectiveState);
			if (!cmd) return;
			const targetValue = next ?? languageState.base;
			const baselineCount = entries.length;
			setOptimisticLanguage({ agentId, baselineCount, value: targetValue });
			setCommandError(undefined);
			try {
				await onCommand(agentId, { type: "prompt", message: cmd });
			} catch (failure) {
				setOptimisticLanguage((cur) => (cur?.agentId === agentId && cur.baselineCount === baselineCount ? null : cur));
				setCommandError(errorMessage(failure));
			}
		},
		[activeOptimisticLanguage, agentId, entries.length, languageState, onCommand],
	);

	const runState: AgentRunState = resolveTurnRunState(thread?.runState, agent?.runState);
	const running = active && isAgentRunningState(runState);
	const effectiveMutationMeta = mutationMeta ?? EMPTY_AGENT_MUTATION_META;
	const hud = useResolvedAgentHud({ active, agent, thread, telemetry, serviceTier, onChangeServiceTier, chatrooms, onSelectChatroom });
	const resolvedCommands = useMemo(
		() =>
			availableCommands && availableCommands.length > 0
				? availableCommands
				: resolveSlashCommands(
						slashCommandKind,
						active ? (thread?.availableCommands ?? thread?.lastKnownCommands) : undefined,
						learnedCommands,
					),
		[active, availableCommands, learnedCommands, slashCommandKind, thread?.availableCommands, thread?.lastKnownCommands],
	);
	const recentFilePaths = useMemo(() => (active ? changedFileItems?.map((i) => i.path) : undefined), [active, changedFileItems]);

	const submitAgentPrompt = (payload: ComposerSubmitPayload): ComposerSent | undefined => {
		if (!agent) return undefined;
		const isBotControlled = isBotControlledAgent(agent);
		const command: AgentCommand = {
			type: running && !isBotControlled ? payload.delivery : "prompt",
			message: payload.message,
			...(payload.images.length > 0 ? { images: payload.images } : {}),
			...(payload.messageId ? { messageId: payload.messageId } : {}),
		};
		const isSlash = payload.message.trim().startsWith("/");
		const localOptId = !usesStoreOptimistic && !isSlash ? `opt-${Date.now()}-${++localOptSeqRef.current}` : undefined;
		if (localOptId) {
			setLocalOptimisticPrompts((prev) => [
				...prev,
				{
					id: localOptId,
					agentId: agent.agentId,
					text: payload.message,
					imageCount: payload.images.length,
					baselineLastEntryId: entries.at(-1)?.id ?? null,
					waking: runState === "hibernated" || runState === "interrupted" || runState === "queued" || thread?.spawnPhase !== undefined,
					settled: false,
				},
			]);
		}
		if (!isSlash) setScrollPinTrigger((n) => n + 1);
		setCommandError(undefined);
		const targetAgentId = agent.agentId;
		const taken = onCommand(targetAgentId, command);
		void taken
			.then(() => localOptId && setLocalOptimisticPrompts((prev) => prev.map((i) => (i.id === localOptId ? { ...i, settled: true } : i))))
			.catch((failure) => {
				if (localOptId) setLocalOptimisticPrompts((prev) => prev.filter((i) => i.id !== localOptId));
				if (prevAgentIdRef.current === targetAgentId) {
					composerRef?.current?.restoreLastDraft();
					setCommandError(errorMessage(failure));
				}
			});
		return { taken };
	};

	return {
		node,
		agentId,
		commandError,
		setCommandError,
		scrollPinTrigger,
		setScrollPinTrigger,
		modelPrefs,
		setModelPrefs,
		inspectedDescendant,
		setInspectedDescendant,
		visibleOptimisticPrompts,
		usesStoreOptimistic,
		setLocalOptimisticPrompts,
		resolvedAgentFilePaths,
		agentFilesLoading,
		runCmd,
		runState,
		running,
		effectiveMutationMeta,
		compacting: active && Boolean(thread?.compacting || effectiveMutationMeta.compactingSince),
		hud,
		resolvedCommands,
		recentFilePaths,
		handleSelectModel: (nextProvider: string, nextModelId: string, nextServiceTier?: ServiceTier, nextThinking?: AgentThinkingLevel) =>
			applyModelSelectionCommand({
				nextProvider,
				nextModelId,
				currentServiceTier: hud.resolvedServiceTier,
				nextServiceTier,
				nextThinking,
				setModelPrefs,
				runCmd,
			}),
		handleSelectThinking: (level: AgentThinkingLevel) => {
			setModelPrefs((cur) => saveLastSelection({ thinking: level }, cur));
			void runCmd({ type: "set_thinking_level", level });
		},
		languageState,
		responseLanguage,
		handleSelectLanguage,
		handleToggleSwarm: (nextEnabled: boolean) => void runCmd({ type: "orchestration", action: "set_swarm", enabled: nextEnabled }),
		handleClearSwarmSettled: () => void runCmd({ type: "orchestration", action: "board_clear" }),
		handleOrchestrationCommand: async (command: AgentOrchestrationCommand) => {
			if (!agentId) return;
			await onCommand(agentId, command);
		},
		handleSteerWorker: async (workerId: string, message: string) => {
			if (!agentId) return;
			await onCommand(agentId, { type: "orchestration", action: "worker_steer", workerId, message });
		},
		submitAgentPrompt,
		effectiveHighlightsOpen,
		handleOpenHighlights: () => {
			setInspectedDescendant(null);
			if (onOpenHighlights) onOpenHighlights();
			else setLocalHighlightsOpen(true);
		},
		handleCloseHighlights: () => {
			setInspectedDescendant(null);
			if (onCloseHighlights) onCloseHighlights();
			else setLocalHighlightsOpen(false);
		},
		swarmActive: thread?.orchestrationState
			? thread.orchestrationState.swarmActive
			: Boolean(agent?.sessionModes?.some((m) => m.trim().toLowerCase() === "swarm")),
		canPrewarm: active && connected && Boolean(agent) && !agent?.archived && runState === "hibernated" && Boolean(onPrewarm),
	};
}

export type AgentThreadController = ReturnType<typeof useAgentThreadController>;

export function LoadEarlierEntriesButton({
	disabled,
	showLoading,
	onClick,
	dataAttr,
}: {
	disabled: boolean;
	showLoading: boolean;
	onClick: () => void;
	dataAttr?: string;
}) {
	return (
		<div className="flex justify-center">
			<Button type="button" variant="secondary" disabled={disabled} onClick={onClick} {...(dataAttr ? { [dataAttr]: "" } : {})}>
				{showLoading && <WorkingRing size={14} />}
				<span>{showLoading ? "Loading earlier entries…" : "Load earlier entries"}</span>
			</Button>
		</div>
	);
}

export function SlashAutocompleteOptions({
	listId,
	suggestions,
	activeIndex,
	optionRadius = "rounded-sm",
	onHover,
	onPick,
}: {
	listId: string;
	suggestions: readonly HarnessSlashCommand[];
	activeIndex: number;
	optionRadius?: string;
	onHover: (index: number) => void;
	onPick: (index: number) => void;
}) {
	return (
		<>
			{suggestions.map((cmd, index) => {
				const active = index === activeIndex;
				return (
					<Pressable
						key={cmd.name}
						variant="row"
						id={`${listId}-${index}`}
						role="option"
						tabIndex={-1}
						aria-selected={active}
						data-autocomplete-option={`/${cmd.name}`}
						data-highlighted={active ? "" : undefined}
						onMouseDown={(e) => e.preventDefault()}
						onMouseEnter={() => onHover(index)}
						onClick={() => onPick(index)}
						className={cn("min-h-7 cursor-default gap-2 px-2 py-1 text-meta text-ink select-none", optionRadius, active && "bg-menu-hi")}
					>
						<span className="shrink-0 font-mono text-meta font-medium text-ink">/{sanitize(cmd.name)}</span>
						{cmd.description && <span className="min-w-0 flex-1 truncate text-meta text-muted">{sanitize(cmd.description)}</span>}
						{cmd.source && <span className="ml-auto shrink-0 text-meta text-subtle">{cmd.source}</span>}
					</Pressable>
				);
			})}
		</>
	);
}

export function applyAutocompleteInsertion(opts: {
	text: string;
	start: number;
	end: number;
	insertion: string;
	textareaRef: RefObject<HTMLTextAreaElement | null>;
	setText: (next: string) => void;
	setCaret: (next: number) => void;
	setIndex: (next: number) => void;
	setDismissed: (next: string | null) => void;
}) {
	const nextCaret = opts.start + opts.insertion.length;
	opts.setText(`${opts.text.slice(0, opts.start)}${opts.insertion}${opts.text.slice(opts.end)}`);
	opts.setCaret(nextCaret);
	opts.setIndex(0);
	opts.setDismissed(null);
	queueMicrotask(() => {
		const el = opts.textareaRef.current;
		if (!el) return;
		el.focus();
		el.setSelectionRange(nextCaret, nextCaret);
	});
}

export function handleAutocompleteMenuKeyDown(opts: {
	event: ReactKeyboardEvent<HTMLTextAreaElement>;
	suggestionCount: number;
	activeIndex: number;
	isSlash: boolean;
	currentText: string;
	pickedSlashName?: string;
	composing: boolean;
	onIndexChange: (updater: (current: number) => number) => void;
	onDismiss: () => void;
	onApply: (index: number) => void;
	onSubmitExactSlash: () => void;
}): boolean {
	const {
		event,
		suggestionCount,
		activeIndex,
		isSlash,
		currentText,
		pickedSlashName,
		composing,
		onIndexChange,
		onDismiss,
		onApply,
		onSubmitExactSlash,
	} = opts;
	if (suggestionCount > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
		event.preventDefault();
		onIndexChange((cur) => (cur + (event.key === "ArrowDown" ? 1 : -1) + suggestionCount) % suggestionCount);
		return true;
	}
	if (suggestionCount > 0 && (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey))) {
		if (composing || event.nativeEvent.isComposing) return true;
		event.preventDefault();
		if (
			event.key === "Enter" &&
			isSlash &&
			pickedSlashName &&
			currentText.trim().toLowerCase() === `/${pickedSlashName.replace(/^\/+/, "").toLowerCase()}`
		) {
			onDismiss();
			onSubmitExactSlash();
		} else {
			onApply(activeIndex);
		}
		return true;
	}
	if (event.key === "Escape") {
		event.preventDefault();
		event.stopPropagation();
		onDismiss();
		return true;
	}
	return false;
}
