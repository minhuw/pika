import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../components/ui";
import {
	agentLabel,
	isSpeculativeAgentId,
	type AgentThreadState,
	type OptimisticUserPrompt,
} from "../client";
import type {
	AgentCommand,
	AgentImage,
	AgentInfo,
	AgentSignal,
	AgentStopTaskResult,
	AgentThinkingLevel,
	AgentUIResponse,
	Checkout,
	ClientRole,
	StopTaskTarget,
} from "../contract";
import { loadFilePathsSWR, normalizeFileListRoot, sharedFileListCache } from "../file-list-cache";
import type { NodeFiles } from "../files";
import { EMPTY_AGENT_MUTATION_META, type AgentMutationMeta } from "../optimistic-ledger";
import { resolveSlashCommands } from "../slash-commands";
import { AgentStreamTargetProvider, useAgentStreamSource, type AgentStreamSource } from "./AgentStreamContext";
import {
	AgentThreadTranscriptBody,
	filterUnmatchedOptimisticPrompts,
	LiveDescendantInspector,
} from "./AgentThreadView";
import {
	ComposerDock,
	type ComposerDockProps,
	type ComposerSubmitPayload,
	type HarnessChangedFileSummary,
	type HarnessSlashCommand,
} from "./ComposerDock";
import type { DescendantSelection } from "./descendants";
import {
	DraftFolderPickerModal,
	DraftTargetHeader,
	useDraftTargetController,
	type DraftThreadSubmitParams,
} from "./DraftThreadView";
import { FloatingHighlightsCard, type FloatingHighlightsCardProps, type FloatingHighlightsChangedFile } from "./FloatingHighlightsCard";
import { useHudTelemetry } from "./hud/HudTelemetryContext";
import { isServiceTier, type ServiceTier } from "./hud/types";
import { isThinkingLevel, loadModelPreferences, saveLastSelection, type HarnessModelProvider, type ModelPreferences } from "./modelPreferences";
import type { SurfaceContextChip } from "./surfaceContext";

type ComposerTelemetryProp = ComposerDockProps extends { telemetry?: infer T } ? Exclude<T, undefined> : Record<string, unknown>;
type ComposerServiceTierProp = ComposerDockProps extends { serviceTier?: infer T } ? Exclude<T, undefined> : "standard" | "fast" | "flex";
type HighlightsChatroomsProp = FloatingHighlightsCardProps extends { chatrooms?: infer T }
	? Exclude<T, undefined>
	: readonly Record<string, unknown>[];

function prefersReducedMotion(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof window.matchMedia === "function" &&
		window.matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

export interface ThreadTabShellProps {
	/** Active shell mode: `"draft"` before first submit, `"agent"` for both `pending:<nonce>` speculative and live sessions. */
	mode: "draft" | "agent";
	/** Stable React mount key preserved across `draft -> pending:<nonce> -> realId` (and rollback). */
	mountKey: string;
	node: string;
	nodeName: string;
	home: string;
	connected: boolean;
	clientRole?: ClientRole;
	providers?: readonly HarnessModelProvider[];
	filePaths?: readonly string[];
	files?: NodeFiles;
	/** Draft target directory / worktree picker props. */
	checkouts?: readonly Checkout[];
	activeWorktreePath?: string;
	listFolders?: (dir: string) => Promise<string[]>;
	onPickNative?: (defaultPath?: string) => Promise<string | null>;
	onOpenSpawnDialog?: () => void;
	onSubmitDraft?: (params: DraftThreadSubmitParams) => Promise<void>;
	/** Live / speculative agent props. */
	agent?: AgentInfo;
	thread?: AgentThreadState;
	changedFiles?: HarnessChangedFileSummary;
	changedFileItems?: readonly FloatingHighlightsChangedFile[];
	onSelectChangedFile?: (path: string) => void;
	highlightsOpen?: boolean;
	onOpenHighlights?: () => void;
	onCloseHighlights?: () => void;
	onReviewChanges?: () => void;
	onConnectProvider?: (providerId?: string) => void;
	onAttach?: (agentId: string) => void;
	onDetach?: (agentId: string) => void;
	onLoadMore?: (agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (agentId: string, entryId: string) => Promise<string>;
	onCommand?: (agentId: string, command: AgentCommand) => Promise<void>;
	onPrewarm?: (agentId: string) => void;
	/** True when the connected daemon advertises `"agent.atomic_config"`, enabling 1-RPC `set_model` with `thinking`. */
	supportsAtomicConfig?: boolean;
	onRespond?: (agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop?: (agentId: string, signal?: AgentSignal) => Promise<void>;
	onStopTask?: (agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onArchive?: (agentId: string, archived: boolean) => Promise<void>;
	onDelete?: (agent: AgentInfo) => void;
	onOpenBrowser?: (agentId: string) => void;
	onOpenShell?: () => void;
	surfaceChips?: readonly SurfaceContextChip[];
	onDismissSurfaceChip?: (id: string) => void;
	telemetry?: ComposerTelemetryProp;
	serviceTier?: ComposerServiceTierProp;
	onChangeServiceTier?: (tier: ComposerServiceTierProp) => void | Promise<void>;
	chatrooms?: HighlightsChatroomsProp;
	onSelectChatroom?: (room: string) => void;
	streamSource?: AgentStreamSource | null;
	availableCommands?: readonly HarnessSlashCommand[];
	learnedCommands?: readonly HarnessSlashCommand[];
	mutationMeta?: AgentMutationMeta;
	/** True when `onCommand` persists optimistic prompts in `NodesClient` (`AgentThreadState.optimisticPrompts`). */
	storeOwnedOptimistic?: boolean;
	/** Compact layout for the right-docked `CompanionAgentPane`. */
	compact?: boolean;
	/** Hide the internal thread header when embedded in Workspace / Companion chrome. */
	hideHeader?: boolean;
	className?: string;
}

const NOOP_ATTACH = () => {};
const NOOP_ASYNC = () => Promise.resolve();

/**
 * Unified 0-unmount Thread Canvas (`remote-zero-latency-motion-design.md` §6 Pillar B1):
 * - Mounted under `key={tab.mountKey ?? tab.id}` across `draft -> pending:<nonce> -> realId` (and rollback).
 * - Keeps ONE single `<ComposerDock>` instance (`mountCount === 1`, preserving `document.activeElement`
 *   and caret position) while Slot 1 crossfades from `<DraftTargetHeader>` to `<AgentThreadTranscriptBody>`
 *   and Slot 2 FLIP-glides (`240ms var(--ease-out-quint)`, instant under reduced motion) from centered draft
 *   position down to the docked bottom frame.
 */
export function ThreadTabShell({
	mode,
	mountKey,
	node,
	nodeName,
	home,
	connected,
	clientRole,
	providers = [],
	filePaths,
	files,
	checkouts = [],
	activeWorktreePath,
	listFolders,
	onPickNative,
	onOpenSpawnDialog,
	onSubmitDraft,
	agent,
	thread,
	changedFiles,
	changedFileItems,
	onSelectChangedFile,
	highlightsOpen,
	onOpenHighlights,
	onCloseHighlights,
	onReviewChanges,
	onConnectProvider,
	onAttach = NOOP_ATTACH,
	onDetach = NOOP_ATTACH,
	onLoadMore,
	onReadEntry,
	onCommand = NOOP_ASYNC,
	onPrewarm,
	supportsAtomicConfig = false,
	onRespond = NOOP_ASYNC,
	onStop = NOOP_ASYNC,
	onStopTask,
	onArchive,
	onDelete,
	onOpenBrowser,
	onOpenShell,
	surfaceChips,
	onDismissSurfaceChip,
	telemetry,
	serviceTier,
	onChangeServiceTier,
	chatrooms,
	onSelectChatroom,
	streamSource,
	availableCommands,
	learnedCommands,
	mutationMeta,
	storeOwnedOptimistic = false,
	compact = false,
	hideHeader = false,
	className,
}: ThreadTabShellProps) {
	const isDraft = mode === "draft";
	const hudCtx = useHudTelemetry();
	const resolvedStreamSource = useAgentStreamSource(streamSource);
	const agentId = !isDraft ? agent?.agentId : undefined;
	const agentCwd = !isDraft ? agent?.cwd : undefined;

	// Shared draft target state stays alive across `draft -> pending:<nonce> -> draft` rollback.
	const draftController = useDraftTargetController({
		nodeId: node,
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
		active: isDraft,
	});

	// Single controlled composer draft state across Draft, Speculative, Live, and Rollback.
	const [draftText, setDraftText] = useState("");
	const [draftImages, setDraftImages] = useState<AgentImage[]>([]);
	const [commandError, setCommandError] = useState<string>();
	const [rollbackNudge, setRollbackNudge] = useState(false);
	const [draftHeaderExiting, setDraftHeaderExiting] = useState(false);
	const [draftHeaderExitActive, setDraftHeaderExitActive] = useState(false);
	const [scrollPinTrigger, setScrollPinTrigger] = useState(0);
	const [agentModelPrefs, setAgentModelPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const [localOptimisticPrompts, setLocalOptimisticPrompts] = useState<OptimisticUserPrompt[]>([]);
	const [agentLoadedFiles, setAgentLoadedFiles] = useState<{ cwd: string; paths: readonly string[] } | null>(null);
	const [agentLoadingFiles, setAgentLoadingFiles] = useState(false);
	const [localHighlightsOpen, setLocalHighlightsOpen] = useState(false);
	const [inspectedDescendant, setInspectedDescendant] = useState<DescendantSelection | null>(null);

	const composerSlotRef = useRef<HTMLDivElement>(null);
	const prevComposerTopRef = useRef<number | null>(null);
	const prevModeRef = useRef<"draft" | "agent">(mode);
	const prevAgentIdRef = useRef<string | undefined>(agentId);
	const draftExitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const draftExitRafRef = useRef<number | null>(null);
	const localOptSeqRef = useRef(0);

	// Clean up draft-exit animation timers on unmount.
	useEffect(() => {
		return () => {
			if (draftExitTimerRef.current !== null) clearTimeout(draftExitTimerRef.current);
			if (draftExitRafRef.current !== null && typeof cancelAnimationFrame === "function") {
				cancelAnimationFrame(draftExitRafRef.current);
			}
		};
	}, []);

	// Reset per-agent errors only when switching to an unrelated agent (never on `pending:<nonce> -> realId`).
	useEffect(() => {
		if (prevAgentIdRef.current !== agentId) {
			const prevWasSpec = isSpeculativeAgentId(prevAgentIdRef.current);
			prevAgentIdRef.current = agentId;
			if (!prevWasSpec && agentId) {
				setCommandError(undefined);
				setLocalOptimisticPrompts([]);
				setInspectedDescendant(null);
				setAgentModelPrefs(loadModelPreferences());
			}
		}
	}, [agentId]);

	// GPU-composited FLIP glide for the single persistent `<ComposerDock>` slot across `draft <-> agent`.
	useLayoutEffect(() => {
		const previousMode = prevModeRef.current;
		prevModeRef.current = mode;
		if (previousMode === mode) return;

		const slotEl = composerSlotRef.current;
		const prevTop = prevComposerTopRef.current;
		prevComposerTopRef.current = null;
		if (!slotEl || prevTop === null || prefersReducedMotion()) return;

		const nextTop = slotEl.getBoundingClientRect().top;
		const deltaY = prevTop - nextTop;
		if (!Number.isFinite(deltaY) || Math.abs(deltaY) < 1) return;

		slotEl.style.transition = "none";
		slotEl.style.transform = `translate3d(0, ${deltaY}px, 0)`;
		slotEl.style.willChange = "transform";
		void slotEl.getBoundingClientRect();
		slotEl.style.transition = "transform 240ms var(--ease-out-quint)";
		slotEl.style.transform = "translate3d(0, 0, 0)";

		const cleanup = () => {
			slotEl.style.transition = "";
			slotEl.style.transform = "";
			slotEl.style.willChange = "";
		};
		const timer = globalThis.setTimeout(cleanup, 260);
		const onTransitionEnd = (event: TransitionEvent) => {
			if (event.target === slotEl && event.propertyName === "transform") {
				globalThis.clearTimeout(timer);
				cleanup();
			}
		};
		slotEl.addEventListener("transitionend", onTransitionEnd);
		return () => {
			globalThis.clearTimeout(timer);
			slotEl.removeEventListener("transitionend", onTransitionEnd);
			cleanup();
		};
	}, [mode]);

	// Trigger brief 120ms opacity fade-out of the Draft header on `draft -> agent` (instant under reduced motion).
	const triggerDraftHeaderFadeOut = useCallback(() => {
		if (prefersReducedMotion()) return;
		if (draftExitTimerRef.current !== null) clearTimeout(draftExitTimerRef.current);
		if (draftExitRafRef.current !== null && typeof cancelAnimationFrame === "function") {
			cancelAnimationFrame(draftExitRafRef.current);
		}
		setDraftHeaderExiting(true);
		setDraftHeaderExitActive(false);
		if (typeof requestAnimationFrame === "function") {
			draftExitRafRef.current = requestAnimationFrame(() => {
				draftExitRafRef.current = null;
				setDraftHeaderExitActive(true);
			});
		} else {
			setDraftHeaderExitActive(true);
		}
		draftExitTimerRef.current = setTimeout(() => {
			draftExitTimerRef.current = null;
			setDraftHeaderExiting(false);
			setDraftHeaderExitActive(false);
		}, 130);
	}, []);

	// Lazily load `@file` candidates for the active live agent's `cwd` via non-sticky SWR cache.
	const normalizedAgentCwd = useMemo(
		() => (agentCwd ? normalizeFileListRoot(agentCwd, home) : ""),
		[agentCwd, home],
	);
	useEffect(() => {
		if (isDraft || filePaths !== undefined || !connected || !files || !normalizedAgentCwd) {
			setAgentLoadingFiles(false);
			return;
		}
		let cancelled = false;
		const cached = sharedFileListCache.peek(files, normalizedAgentCwd, { home });
		if (cached) {
			setAgentLoadedFiles({ cwd: normalizedAgentCwd, paths: cached.paths });
			setAgentLoadingFiles(false);
		} else {
			setAgentLoadingFiles(true);
		}
		void loadFilePathsSWR(files, normalizedAgentCwd, {
			home,
			onUpdate: (freshPaths) => {
				if (!cancelled) {
					setAgentLoadedFiles({ cwd: normalizedAgentCwd, paths: freshPaths });
					setAgentLoadingFiles(false);
				}
			},
		}).then((paths) => {
			if (!cancelled) {
				setAgentLoadedFiles({ cwd: normalizedAgentCwd, paths });
				setAgentLoadingFiles(false);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [connected, filePaths, files, home, isDraft, normalizedAgentCwd]);

	const streamTarget = useMemo(
		() => (!isDraft && resolvedStreamSource && agentId ? { source: resolvedStreamSource, node, agentId } : null),
		[agentId, isDraft, node, resolvedStreamSource],
	);

	const entries = thread?.entries ?? [];
	const usesStoreOptimistic = thread?.optimisticPrompts !== undefined || storeOwnedOptimistic;
	const activeOptimisticSource = usesStoreOptimistic ? (thread?.optimisticPrompts ?? []) : localOptimisticPrompts;
	const visibleOptimisticPrompts = useMemo(
		() => (agentId ? filterUnmatchedOptimisticPrompts(activeOptimisticSource, agentId, entries) : []),
		[activeOptimisticSource, agentId, entries],
	);

	useEffect(() => {
		if (usesStoreOptimistic || localOptimisticPrompts.length === 0) return;
		if (visibleOptimisticPrompts.length < localOptimisticPrompts.length) {
			setLocalOptimisticPrompts(visibleOptimisticPrompts);
		}
	}, [localOptimisticPrompts.length, usesStoreOptimistic, visibleOptimisticPrompts]);

	const runAgentCmd = useCallback(
		async (command: AgentCommand) => {
			if (!agentId) return;
			setCommandError(undefined);
			try {
				await onCommand(agentId, command);
			} catch (failure) {
				setCommandError(failure instanceof Error ? failure.message : String(failure));
			}
		},
		[agentId, onCommand],
	);

	const runState = thread?.runState ?? agent?.runState ?? "idle";
	const running = !isDraft && (runState === "running" || runState === "waiting_approval" || runState === "queued");
	const effectiveMutationMeta = mutationMeta ?? EMPTY_AGENT_MUTATION_META;
	const compacting = !isDraft && Boolean(thread?.compacting || effectiveMutationMeta.compactingSince);

	const agentHudMeta = agent as (AgentInfo & { telemetry?: ComposerTelemetryProp; serviceTier?: ComposerServiceTierProp }) | undefined;
	const threadHudMeta = thread as (AgentThreadState & { telemetry?: ComposerTelemetryProp; serviceTier?: ComposerServiceTierProp }) | undefined;
	const resolvedTelemetry = !isDraft
		? (telemetry ?? hudCtx?.telemetry ?? threadHudMeta?.telemetry ?? agentHudMeta?.telemetry)
		: undefined;
	const resolvedServiceTier = !isDraft
		? (serviceTier ??
			hudCtx?.serviceTier ??
			(isServiceTier(threadHudMeta?.serviceTier) ? threadHudMeta.serviceTier : undefined) ??
			(isServiceTier(agentHudMeta?.serviceTier) ? agentHudMeta.serviceTier : undefined))
		: draftController.serviceTier;
	const resolvedOnChangeServiceTier = !isDraft
		? (onChangeServiceTier ?? hudCtx?.onChangeServiceTier)
		: draftController.handleServiceTierChange;

	const resolvedCommands = useMemo(() => {
		if (isDraft) {
			return availableCommands && availableCommands.length > 0
				? availableCommands
				: resolveSlashCommands("agent", undefined, learnedCommands);
		}
		if (availableCommands && availableCommands.length > 0) return availableCommands;
		return resolveSlashCommands("agent", thread?.availableCommands ?? thread?.lastKnownCommands, learnedCommands);
	}, [availableCommands, isDraft, learnedCommands, thread?.availableCommands, thread?.lastKnownCommands]);

	const resolvedFilePaths = isDraft
		? draftController.resolvedFilePaths
		: (filePaths ?? (agentLoadedFiles?.cwd === normalizedAgentCwd ? agentLoadedFiles.paths : []));
	const resolvedFilePathsLoading = isDraft ? draftController.filePathsLoading : agentLoadingFiles;
	const recentFilePaths = useMemo(
		() => (!isDraft ? changedFileItems?.map((item) => item.path) : undefined),
		[changedFileItems, isDraft],
	);

	const handleAgentSelectModel = (
		nextProvider: string,
		nextModelId: string,
		nextServiceTier?: ServiceTier,
		nextThinking?: AgentThinkingLevel,
	) => {
		const currentTier = resolvedServiceTier ?? "standard";
		const includeTier = nextServiceTier !== undefined && nextServiceTier !== currentTier;
		const includeThinking = Boolean(supportsAtomicConfig && nextThinking !== undefined);
		setAgentModelPrefs((current) =>
			saveLastSelection(
				{
					provider: nextProvider,
					modelId: nextModelId,
					...(includeTier ? { serviceTier: nextServiceTier } : {}),
					...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
				},
				current,
			),
		);
		void runAgentCmd({
			type: "set_model",
			provider: nextProvider,
			modelId: nextModelId,
			...(includeTier ? { serviceTier: nextServiceTier } : {}),
			...(includeThinking ? { thinking: nextThinking } : {}),
		});
		if (!includeThinking && nextThinking !== undefined) {
			void runAgentCmd({ type: "set_thinking_level", level: nextThinking });
		}
	};

	const handleAgentSelectThinking = (level: AgentThinkingLevel) => {
		setAgentModelPrefs((current) => saveLastSelection({ thinking: level }, current));
		void runAgentCmd({ type: "set_thinking_level", level });
	};

	const handleAgentToggleSelfdrive = () => {
		void runAgentCmd({ type: "prompt", message: "/selfdrive" });
	};

	const handleAgentToggleSwarm = (nextEnabled: boolean) => {
		void runAgentCmd({ type: "prompt", message: nextEnabled ? "/swarm on" : "/swarm off" });
	};

	const handleClearSwarmSettled = () => {
		void runAgentCmd({ type: "prompt", message: "/swarm board clear" });
	};

	const handleDraftValueChange = (nextValue: string) => {
		setDraftText(nextValue);
		if (isDraft) {
			const hasMention = /(?:^|\s)@/.test(nextValue);
			if (hasMention !== draftController.mentionRequested) {
				draftController.setMentionRequested(hasMention);
			}
			if (rollbackNudge) setRollbackNudge(false);
		}
	};

	const handleSubmit = (payload: ComposerSubmitPayload) => {
		if (isDraft) {
			if (!onSubmitDraft) return;
			// Synchronously validate custom path / branch name before transitioning out of draft.
			let built: { params: DraftThreadSubmitParams; saveCustomCwd?: string };
			try {
				built = draftController.buildSubmitParams(payload);
			} catch (validationError) {
				// `buildSubmitParams` already surfaced the inline validation message on `draftController.error`.
				// Re-throw so `ComposerDock` keeps the controlled draft text/images intact.
				setRollbackNudge(true);
				throw validationError;
			}
			const { params, saveCustomCwd } = built;
			const savedDraftText = draftText;
			const savedDraftImages = [...draftImages];

			// Capture pre-transition vertical offset for the 240ms FLIP composer glide.
			prevComposerTopRef.current = composerSlotRef.current?.getBoundingClientRect().top ?? null;
			setRollbackNudge(false);
			setCommandError(undefined);
			setDraftText("");
			setDraftImages([]);
			setScrollPinTrigger((n) => n + 1);
			triggerDraftHeaderFadeOut();

			// Invoke `onSubmitDraft` synchronously so `beginSpeculativeThread` + `replaceDraftWithAgent`
			// commit at t = 0ms, while keeping `<ComposerDock>` immediately unlocked for follow-ups.
			let submitPromise: Promise<void>;
			try {
				submitPromise = Promise.resolve(onSubmitDraft(params));
			} catch (syncError) {
				prevComposerTopRef.current = composerSlotRef.current?.getBoundingClientRect().top ?? null;
				const msg = syncError instanceof Error ? syncError.message : String(syncError);
				setDraftText((cur) => (cur === "" ? savedDraftText : cur));
				if (savedDraftImages.length > 0) {
					setDraftImages((cur) => (cur.length === 0 ? savedDraftImages : cur));
				}
				draftController.setError(msg);
				setRollbackNudge(true);
				throw syncError;
			}

			void submitPromise
				.then(() => {
					draftController.recordRecentCustomCwd(saveCustomCwd);
				})
				.catch((failure) => {
					prevComposerTopRef.current = composerSlotRef.current?.getBoundingClientRect().top ?? null;
					const msg = failure instanceof Error ? failure.message : String(failure);
					setDraftHeaderExiting(false);
					setDraftHeaderExitActive(false);
					setDraftText((cur) => (cur === "" ? savedDraftText : cur));
					if (savedDraftImages.length > 0) {
						setDraftImages((cur) => (cur.length === 0 ? savedDraftImages : cur));
					}
					draftController.setError(msg);
					setRollbackNudge(true);
					queueMicrotask(() => {
						composerSlotRef.current?.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")?.focus();
					});
				});
			return;
		}

		if (!agent) return;
		const rawDraft = draftText;
		const prevImages = [...draftImages];
		const attachedImages = payload.images.length > 0 ? payload.images : undefined;
		const command: AgentCommand = running
			? { type: payload.delivery, message: payload.message, ...(attachedImages ? { images: attachedImages } : {}) }
			: { type: "prompt", message: payload.message, ...(attachedImages ? { images: attachedImages } : {}) };
		const isSlashCommand = payload.message.trim().startsWith("/");
		const localOptId =
			!usesStoreOptimistic && !isSlashCommand ? `opt-${Date.now()}-${++localOptSeqRef.current}` : undefined;
		if (localOptId) {
			setLocalOptimisticPrompts((prev) => [
				...prev,
				{
					id: localOptId,
					agentId: agent.agentId,
					text: payload.message,
					imageCount: payload.images.length,
					baselineLastEntryId: entries.at(-1)?.id ?? null,
					waking:
						runState === "hibernated" ||
						runState === "interrupted" ||
						runState === "queued" ||
						thread?.speculativePhase !== undefined,
					settled: false,
				},
			]);
		}
		if (!isSlashCommand) {
			setScrollPinTrigger((n) => n + 1);
		}
		setDraftText("");
		setDraftImages([]);
		setCommandError(undefined);

		void onCommand(agent.agentId, command)
			.then(() => {
				if (localOptId) {
					setLocalOptimisticPrompts((prev) => prev.map((item) => (item.id === localOptId ? { ...item, settled: true } : item)));
				}
			})
			.catch((failure) => {
				if (localOptId) {
					setLocalOptimisticPrompts((prev) => prev.filter((item) => item.id !== localOptId));
				}
				setDraftText((cur) => (cur === "" ? rawDraft : cur));
				if (prevImages.length > 0) {
					setDraftImages((cur) => (cur.length === 0 ? prevImages : cur));
				}
				setCommandError(failure instanceof Error ? failure.message : String(failure));
			});
	};

	const activeProvider = isDraft ? draftController.provider : agent?.provider;
	const activeModelId = isDraft ? draftController.modelId : agent?.model;
	const activeThinking: AgentThinkingLevel | undefined = isDraft
		? draftController.thinking
		: isThinkingLevel(agent?.thinking)
			? agent.thinking
			: undefined;

	const canPrewarm =
		!isDraft &&
		connected &&
		Boolean(agent) &&
		!isSpeculativeAgentId(agent?.agentId) &&
		!agent?.archived &&
		runState === "hibernated" &&
		Boolean(onPrewarm);

	const effectiveHighlightsOpen = highlightsOpen ?? localHighlightsOpen;
	const handleOpenHighlights = onOpenHighlights ?? (() => setLocalHighlightsOpen(true));
	const handleCloseHighlights = onCloseHighlights ?? (() => setLocalHighlightsOpen(false));
	const swarmActive = Boolean(agent?.sessionModes?.some((m) => m.trim().toLowerCase() === "swarm"));
	const resolvedChatrooms =
		chatrooms ??
		hudCtx?.chatrooms ??
		(resolvedTelemetry && typeof resolvedTelemetry === "object" && "chatrooms" in resolvedTelemetry
			? (resolvedTelemetry as { chatrooms?: HighlightsChatroomsProp }).chatrooms
			: undefined);
	const resolvedOnSelectChatroom = onSelectChatroom ?? hudCtx?.onSelectChatroom;
	const highlightsHudProps = {
		...(resolvedChatrooms !== undefined ? { chatrooms: resolvedChatrooms } : {}),
		...(resolvedOnSelectChatroom ? { onSelectChatroom: resolvedOnSelectChatroom } : {}),
	} as unknown as Partial<FloatingHighlightsCardProps>;

	const composerHudProps = {
		...(resolvedTelemetry !== undefined ? { telemetry: resolvedTelemetry } : {}),
		...(resolvedServiceTier !== undefined ? { serviceTier: resolvedServiceTier } : {}),
		...(resolvedOnChangeServiceTier ? { onChangeServiceTier: resolvedOnChangeServiceTier } : {}),
	} as unknown as Partial<ComposerDockProps>;

	return (
		<AgentStreamTargetProvider value={streamTarget}>
			<div
				className={cx(
					"relative flex min-h-0 min-w-0 flex-1 bg-[var(--ws-inset,var(--color-page))] text-ink",
					className,
				)}
				data-thread-shell={isDraft ? "draft" : "agent"}
				data-thread-mount-key={mountKey}
				{...(isDraft
					? { "data-draft-thread": "" }
					: agent
						? {
								"data-agent-thread": agent.agentId,
								"data-agent-status": runState,
								"aria-label": agentLabel(agent),
							}
						: {})}
			>
				<div
					className={cx(
						"relative flex min-h-0 min-w-0 flex-1 flex-col",
						isDraft && (compact ? "justify-end overflow-y-auto" : "justify-center overflow-y-auto"),
					)}
				>
				{/* SLOT 1: Upper body (Draft target header <-> Speculative/Live agent transcript) */}
				{isDraft ? (
					<div
						className={cx(
							"mx-auto w-full shrink-0",
							compact ? "px-3 pt-3 pb-2" : "max-w-[780px] px-5 pt-8 pb-3",
						)}
						data-draft-header-slot=""
					>
						<DraftTargetHeader
							nodeName={nodeName}
							home={home}
							controller={draftController}
							connected={connected}
							compact={compact}
							onOpenSpawnDialog={onOpenSpawnDialog}
						/>
					</div>
				) : agent ? (
					<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
						{draftHeaderExiting && (
							<div
								aria-hidden="true"
								data-draft-header-exiting=""
								className={cx(
									"pointer-events-none absolute inset-x-0 top-0 z-10 mx-auto w-full transition-opacity duration-(--dur-micro) ease-(--ease-standard) motion-reduce:transition-none",
									compact ? "px-3 pt-3" : "max-w-[780px] px-5 pt-6",
									draftHeaderExitActive ? "opacity-0" : "opacity-100",
								)}
							>
								<div className="space-y-2 px-0.5">
									<div className="text-[18px] leading-[1.3] font-semibold tracking-[-0.015em] text-ink">New thread</div>
									<div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
										<span className="font-medium text-ink">{nodeName}</span>
										<span className="text-subtle">·</span>
										<span className="truncate font-medium text-ink">{draftController.targetTriggerLabel}</span>
									</div>
								</div>
							</div>
						)}
						<AgentThreadTranscriptBody
							node={node}
							nodeName={nodeName}
							home={home}
							agent={agent}
							thread={thread}
							connected={connected}
							changedFileItems={changedFileItems}
							onSelectChangedFile={onSelectChangedFile}
							highlightsOpen={effectiveHighlightsOpen}
							onCloseHighlights={handleCloseHighlights}
							onAttach={onAttach}
							onDetach={onDetach}
							onLoadMore={onLoadMore}
							onReadEntry={onReadEntry}
							onCommand={onCommand}
							onRespond={onRespond}
							onStop={onStop}
							onStopTask={onStopTask}
							onArchive={onArchive}
							onDelete={onDelete}
							onOpenBrowser={onOpenBrowser}
							onOpenShell={onOpenShell}
							chatrooms={chatrooms}
							onSelectChatroom={onSelectChatroom}
							telemetry={resolvedTelemetry}
							streamSource={streamSource}
							mutationMeta={effectiveMutationMeta}
							visibleOptimisticPrompts={visibleOptimisticPrompts}
							scrollPinTrigger={scrollPinTrigger}
							mountKey={mountKey}
							compact={compact}
							hideHeader={hideHeader}
							renderInspector={false}
							onCommandError={setCommandError}
						/>
						{!compact && (
							<FloatingHighlightsCard
								open={effectiveHighlightsOpen}
								onClose={handleCloseHighlights}
								swarmBoard={thread?.swarmBoard}
								swarmActive={swarmActive}
								onClearSwarmSettled={handleClearSwarmSettled}
								subagentsTelemetry={thread?.subagentsTelemetry}
								herderRuns={thread?.herderRuns}
								councils={thread?.councils}
								processes={thread?.processes}
								changedFiles={changedFileItems}
								onSelectChangedFile={onSelectChangedFile}
								onSelectDescendant={setInspectedDescendant}
								{...(onStopTask ? { onStopTask: (target) => onStopTask(agent.agentId, target) } : {})}
								mutationMeta={effectiveMutationMeta}
								{...highlightsHudProps}
								connected={connected}
								className="max-lg:hidden"
							/>
						)}
					</div>
				) : (
					<div className="flex flex-1 items-center justify-center p-8 text-[13px] text-subtle" data-agent-missing="">
						Agent session is not available on {nodeName}.
					</div>
				)}

				{/* SLOT 2: Single persistent ComposerDock wrapped in FLIP container — NEVER unmounts across draft -> pending -> real! */}
				{(isDraft || agent) && (
					<div
						ref={composerSlotRef}
						className={cx(
							"shrink-0 bg-[var(--ws-inset,var(--color-page))]",
							isDraft
								? compact
									? "px-3 pt-1 pb-3"
									: "px-5 pt-0 pb-8"
								: compact
									? "px-3 pt-1.5 pb-3"
									: "px-5 pt-2 pb-4",
							isDraft && rollbackNudge && draftController.error && "pika-rollback-nudge",
						)}
						data-thread-composer-slot={isDraft ? "draft" : "agent"}
					>
						{!isDraft && commandError && (
							<div className={cx("mx-auto mb-1.5 w-full px-1", !compact && "max-w-[780px]")}>
								<p role="alert" className="text-[12px] text-red" data-agent-command-error="">
									{commandError}
								</p>
							</div>
						)}
						<ComposerDock
							value={draftText}
							onValueChange={handleDraftValueChange}
							images={draftImages}
							onImagesChange={setDraftImages}
							providers={providers}
							provider={activeProvider}
							modelId={activeModelId}
							onSelectModel={isDraft ? draftController.handleSelectModel : handleAgentSelectModel}
							supportsAtomicConfig={!isDraft && supportsAtomicConfig}
							canManageProviders={clientRole === "admin"}
							onConnectProvider={onConnectProvider}
							thinking={activeThinking}
							onThinkingChange={isDraft ? draftController.handleThinkingChange : handleAgentSelectThinking}
							{...(isDraft
								? {
										selfdrive: draftController.selfdrive,
										onToggleSelfdrive: draftController.setSelfdrive,
									}
								: {
										sessionModes: agent?.sessionModes,
										onToggleSelfdrive: handleAgentToggleSelfdrive,
										onToggleSwarm: handleAgentToggleSwarm,
										swarmBoard: thread?.swarmBoard,
										onOpenSwarmBoard: compact ? undefined : handleOpenHighlights,
										contextUsage: agent?.contextUsage,
										onCompact: () => void runAgentCmd({ type: "compact" }),
										compacting,
										mutationMeta: effectiveMutationMeta,
										changedFiles: compact || effectiveHighlightsOpen ? undefined : changedFiles,
										onReviewChanges,
										onAbort: () => void runAgentCmd({ type: "abort" }),
										...(agentId && onPrewarm ? { onPrewarm: () => onPrewarm(agentId) } : {}),
										canPrewarm,
										...(agentId ? { prewarmScopeKey: agentId } : {}),
									})}
							{...(surfaceChips ? { surfaceChips } : {})}
							{...(onDismissSurfaceChip ? { onDismissSurfaceChip } : {})}
							filePaths={resolvedFilePaths}
							{...(recentFilePaths && recentFilePaths.length > 0 ? { recentFilePaths } : {})}
							filePathsLoading={resolvedFilePathsLoading}
							availableCommands={resolvedCommands}
							slashCommandKind="agent"
							running={running}
							disabled={!connected}
							autoFocus={isDraft && !compact}
							error={isDraft ? draftController.error : undefined}
							placeholder={
								isDraft
									? compact
										? "Ask anything…"
										: "Ask anything, @ to mention files, / for commands…"
									: undefined
							}
							onSubmit={handleSubmit}
							modelPreferences={isDraft ? draftController.prefs : agentModelPrefs}
							onModelPreferencesChange={isDraft ? draftController.setPrefs : setAgentModelPrefs}
							compact={compact}
							{...composerHudProps}
							{...(compact ? { className: "max-w-none" } : {})}
						/>
					</div>
				)}
				</div>

				{!isDraft && agent && inspectedDescendant && (
					<LiveDescendantInspector
						selection={inspectedDescendant}
						fallbackSubagents={thread?.subagentsTelemetry}
						fallbackHerderRuns={thread?.herderRuns}
						fallbackCouncils={thread?.councils}
						connected={connected}
						onClose={() => setInspectedDescendant(null)}
						{...(onStopTask ? { onStopTask: (target) => onStopTask(agent.agentId, target) } : {})}
					/>
				)}

				<DraftFolderPickerModal nodeName={nodeName} home={home} controller={draftController} />
			</div>
		</AgentStreamTargetProvider>
	);
}
