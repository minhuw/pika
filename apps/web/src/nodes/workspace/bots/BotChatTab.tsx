import { ChevronDown, ChevronRight, Plus, RefreshCw, Shield, Square, Wrench } from "lucide-react";
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { uiIcon } from "../../../components/icons";
import { KubaiBotsEmptyHero } from "../../../components/KubaiIcons";
import { Markdown } from "../../../components/Markdown";
import { cx } from "../../../components/ui";
import { Button } from "../../../components/ui-shadcn/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui-shadcn/select";
import { ApiContext, type BotConversationSummary, type CloudBotRecord, type LogicalProject } from "../../../lib/api";
import {
	CLOUD_NODE_ID,
	CloudApiClient,
	type CloudConversationDetail,
	type CloudConversationSummary,
	type CloudImageAttachment,
	type CloudMessageEntry,
	extractLiveStreamFromSnapshot,
	generateCloudRequestId,
	normalizeCloudMessageEntry,
} from "../../../lib/cloud";
import type { AgentThreadState, NodeView } from "../../client";
import {
	type AgentCommand,
	type AgentContextCategory,
	type AgentContextDetailsResult,
	type AgentImage,
	type AgentInfo,
	type AgentSignal,
	type AgentSlashCommand,
	type AgentStopTaskResult,
	type AgentThinkingLevel,
	type AgentUIResponse,
	type ClientRole,
	type ServiceTier,
	type StopTaskTarget,
	sanitize,
} from "../../contract";
import type { AgentMutationMeta } from "../../optimistic-ledger";
import { ComposerDock, type ComposerSubmitPayload } from "../ComposerDock";
import {
	type HarnessModelProvider,
	isThinkingLevel,
	loadModelPreferences,
	type ModelSelection,
	parseModelKey,
	saveLastSelection,
} from "../modelPreferences";
import { WorkingRing } from "../status";
import { useDraftLanguage } from "../threadCanvasHooks";
import {
	BOT_PRESET_LABEL,
	errorText,
	formatTimeAgo,
	isBotPaused,
	presetToLegacyPermissionMode,
	resolveBotPreset,
	resolveProjectName,
} from "./types";

const CLOUD_POLL_INTERVAL_MS = 1_500;

export interface BotChatSpawnInput {
	message: string;
	images?: AgentImage[];
	messageId?: string;
	projectId?: string;
	name?: string;
	provider?: string;
	model?: string;
	thinking?: AgentThinkingLevel;
	serviceTier?: ServiceTier;
	language?: string;
}

export interface BotChatTabProps {
	bot: CloudBotRecord;
	/** Optional Cloud API client; automatically created from `ApiContext` when available. */
	cloudClient?: CloudApiClient | null;
	/** Existing Bot Cloud Conversations from `GET /api/v1/bots/:id` (`detail.conversations`). */
	conversations?: readonly BotConversationSummary[];
	/** Currently open Cloud Conversation ID (controlled or unmanaged). */
	selectedConversationId?: string;
	onSelectConversation?: (convId: string | undefined) => void;
	onConversationCreated?: (conv: CloudConversationSummary) => void;
	/** Workspace logical Projects used to resolve project names in the scope picker. */
	projects?: readonly LogicalProject[];
	/** Authoritative granted project IDs for this Bot (defaults to `bot.projectIds`). */
	grantedProjectIds?: readonly string[];
	/** Enables SSE streaming when server advertises SSE; otherwise polls while a turn is active. */
	sseSupported?: boolean;
	/** Optional legacy props retained for backward compatibility with existing callers/tests. */
	hostNode?: NodeView | undefined;
	chatAgent?: AgentInfo | undefined;
	chatThread?: AgentThreadState | undefined;
	providers?: readonly HarnessModelProvider[];
	clientRole?: ClientRole;
	mutationMeta?: AgentMutationMeta;
	availableCommands?: readonly AgentSlashCommand[];
	storeOwnedOptimistic?: boolean;
	onConnectProvider?: (providerId?: string) => void;
	onSpawnChat?: (input: BotChatSpawnInput) => Promise<void>;
	onAttach?: (agentId: string) => void;
	onDetach?: (agentId: string) => void;
	onLoadMore?: (agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (agentId: string, entryId: string) => Promise<string>;
	onReadContextDetails?: (agentId: string, category: AgentContextCategory) => Promise<AgentContextDetailsResult>;
	onCommand?: (agentId: string, command: AgentCommand) => Promise<void>;
	onPrewarm?: (agentId: string) => void;
	onRespond?: (agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop?: (agentId: string, signal?: AgentSignal) => Promise<void>;
	onDismissInterruption?: (agentId: string) => Promise<void>;
	onStopTask?: (agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onChangeServiceTier?: (tier: ServiceTier) => void | Promise<void>;
	onRequestMoveMachine?: () => void;
	hasOtherOnlineNodes?: boolean;
}

/** Finds the best matching provider ID for a bare model ID (preferring configured providers). */
function lookupProviderForModelId(modelId: string, providers: readonly HarnessModelProvider[]): string | undefined {
	const configured = providers.find((p) => p.configured && p.models.some((m) => m.id === modelId));
	if (configured) return configured.providerId;
	const any = providers.find((p) => p.models.some((m) => m.id === modelId));
	return any?.providerId;
}

/**
 * Resolves the initial `(provider, modelId)` selection for a bot's Chat tab:
 * - Splits `"provider/model"` strings properly (never pairing them with `lastModel.provider`).
 * - Looks up the provider for bare model IDs in `providers` (leaving `provider` unset if unknown,
 *   never pairing a bare model ID with an unrelated `lastModel.provider`).
 * - When `defaultModel` is unset and configured Cloud `providers` are available, reuses `lastModel`
 *   ONLY if it matches a configured provider+model, otherwise picks the first configured Cloud model
 *   (preventing stale local-node preferences or omitted `provider` from hitting `cloud_magpie_not_configured`).
 */
export function resolveBotChatModelSelection(
	defaultModel: string | null | undefined,
	providers: readonly HarnessModelProvider[],
	lastModel: ModelSelection | undefined,
): { provider?: string; modelId?: string } {
	const trimmed = typeof defaultModel === "string" ? defaultModel.trim() : "";
	if (trimmed) {
		const parsed = parseModelKey(trimmed);
		if (parsed) {
			if (providers.length > 0 && !providers.some((p) => p.providerId === parsed.provider)) {
				const exactModelProvider = lookupProviderForModelId(trimmed, providers);
				if (exactModelProvider) {
					return { provider: exactModelProvider, modelId: trimmed };
				}
			}
			return { provider: parsed.provider, modelId: parsed.modelId };
		}
		const matchedProvider = lookupProviderForModelId(trimmed, providers);
		return matchedProvider ? { provider: matchedProvider, modelId: trimmed } : { modelId: trimmed };
	}
	const configuredProviders = providers.filter((p) => p.configured && p.models.length > 0);
	if (configuredProviders.length > 0) {
		if (lastModel?.provider && lastModel?.modelId) {
			const matchedProvider =
				configuredProviders.find((p) => p.providerId === lastModel.provider) ??
				configuredProviders.find((p) => p.providerId.toLowerCase() === lastModel.provider.toLowerCase());
			if (matchedProvider) {
				const matchedModel = matchedProvider.models.find((m) => m.id === lastModel.modelId);
				if (matchedModel) {
					return { provider: matchedProvider.providerId, modelId: matchedModel.id };
				}
			}
		}
		const firstProvider = configuredProviders[0]!;
		const firstModel = firstProvider.models[0]!;
		return { provider: firstProvider.providerId, modelId: firstModel.id };
	}
	return lastModel ? { provider: lastModel.provider, modelId: lastModel.modelId } : {};
}

interface TranscriptBlock {
	kind: "text" | "thinking" | "tool_call";
	text?: string;
	name?: string;
}

function extractEntryRole(rawEntry: CloudMessageEntry): string {
	const entry = normalizeCloudMessageEntry(rawEntry) ?? rawEntry;
	if (entry.type === "compaction" || entry.kind === "pi.compaction") return "compaction";
	const nested = entry.message?.role;
	if (typeof nested === "string") return nested;
	if (typeof entry.role === "string") return entry.role;
	return entry.type || "message";
}

function extractEntryBlocks(rawEntry: CloudMessageEntry): TranscriptBlock[] {
	const entry = normalizeCloudMessageEntry(rawEntry) ?? rawEntry;
	const rawContent = entry.message?.content ?? entry.content;
	if (typeof rawContent === "string") {
		return rawContent ? [{ kind: "text", text: rawContent }] : [];
	}
	if (!Array.isArray(rawContent)) return [];
	const blocks: TranscriptBlock[] = [];
	for (const part of rawContent) {
		if (typeof part === "string") {
			if (part) blocks.push({ kind: "text", text: part });
			continue;
		}
		if (!part || typeof part !== "object") continue;
		const rec = part as Record<string, unknown>;
		const type = typeof rec.type === "string" ? rec.type : "";
		if (type === "text" && typeof rec.text === "string") {
			blocks.push({ kind: "text", text: rec.text });
		} else if (type === "thinking") {
			const thought = typeof rec.thinking === "string" ? rec.thinking : typeof rec.text === "string" ? rec.text : "";
			if (thought) blocks.push({ kind: "thinking", text: thought });
		} else if (type === "toolCall" || type === "tool_use") {
			blocks.push({ kind: "tool_call", name: typeof rec.name === "string" ? rec.name : "tool" });
		}
	}
	return blocks;
}

function mergeEntries(existing: readonly CloudMessageEntry[], incoming: readonly CloudMessageEntry[]): CloudMessageEntry[] {
	const map = new Map<number, CloudMessageEntry>();
	for (const entry of existing) map.set(entry.id, entry);
	for (const entry of incoming) map.set(entry.id, entry);
	return [...map.values()].sort((a, b) => a.id - b.id);
}

function toCloudImages(images: readonly AgentImage[] | undefined): CloudImageAttachment[] {
	if (!images || images.length === 0) return [];
	const out: CloudImageAttachment[] = [];
	for (const img of images) {
		if (img.mimeType === "image/png" || img.mimeType === "image/jpeg" || img.mimeType === "image/webp") {
			out.push({ type: "image", data: img.data, mimeType: img.mimeType });
		}
	}
	return out;
}

function ThinkingBlock({ text }: { text: string }) {
	const [open, setOpen] = useState(false);
	if (!text.trim()) return null;
	return (
		<div className="mb-1.5 rounded-sm bg-soft/60 text-meta">
			<button
				type="button"
				onClick={() => setOpen((prev) => !prev)}
				aria-expanded={open}
				className="flex h-6 w-full items-center gap-1.5 px-2 text-left text-meta font-medium text-muted hover:text-ink"
			>
				{open ? <ChevronDown {...uiIcon(14)} /> : <ChevronRight {...uiIcon(14)} />}
				<span>Thought process</span>
			</button>
			{open && <div className="border-t border-line px-2.5 py-2 whitespace-pre-wrap text-meta text-muted">{text}</div>}
		</div>
	);
}

function BotChatTranscriptRow({ entry }: { entry: CloudMessageEntry }) {
	const role = extractEntryRole(entry);
	if (role === "compaction") {
		return (
			<div className="my-2 flex items-center gap-3 text-meta text-subtle" data-bot-chat-message="compaction">
				<span className="h-px flex-1 bg-line" />
				<span>Context compacted</span>
				<span className="h-px flex-1 bg-line" />
			</div>
		);
	}
	const blocks = extractEntryBlocks(entry);
	const errorTextVal = typeof entry.message?.errorMessage === "string" ? entry.message.errorMessage : undefined;

	if (role === "user") {
		const text = blocks
			.filter((b) => b.kind === "text" && b.text)
			.map((b) => b.text!)
			.join("\n");
		if (!text) return null;
		return (
			<div className="flex justify-end" data-bot-chat-message="user" data-bot-chat-entry-id={entry.id}>
				<div className="max-w-[82%] rounded-md bg-soft px-3.5 py-2 text-read whitespace-pre-wrap break-words text-ink">
					{text}
				</div>
			</div>
		);
	}

	if (role === "toolResult") {
		const toolName = typeof entry.message?.toolName === "string" ? entry.message.toolName : "Tool result";
		const isError = Boolean(entry.message?.isError);
		const summary = blocks
			.map((b) => b.text ?? "")
			.filter(Boolean)
			.join("\n");
		return (
			<div
				className={cx("rounded-sm px-3 py-2 text-meta", isError ? "bg-red-soft text-red" : "bg-soft/60 text-muted")}
				data-bot-chat-message="toolResult"
				data-bot-chat-entry-id={entry.id}
			>
				<div className="flex items-center gap-1.5 font-medium text-ink">
					<Wrench {...uiIcon(14)} className="text-subtle" />
					<span>{toolName}</span>
				</div>
				{summary && <pre className="mt-1 max-h-32 overflow-auto font-mono text-meta whitespace-pre-wrap break-words">{summary}</pre>}
			</div>
		);
	}

	const thinking = blocks
		.filter((b) => b.kind === "thinking" && b.text)
		.map((b) => b.text!)
		.join("\n");
	const text = blocks
		.filter((b) => b.kind === "text" && b.text)
		.map((b) => b.text!)
		.join("\n\n");
	const toolCalls = blocks.filter((b) => b.kind === "tool_call");
	if (!thinking && !text && toolCalls.length === 0 && !errorTextVal) return null;

	return (
		<div className="min-w-0 space-y-1.5 text-read text-ink" data-bot-chat-message="assistant" data-bot-chat-entry-id={entry.id}>
			{thinking && <ThinkingBlock text={thinking} />}
			{toolCalls.length > 0 && (
				<div className="flex flex-wrap gap-1.5">
					{toolCalls.map((call, idx) => (
						<span key={idx} className="inline-flex items-center gap-1 rounded-xs bg-soft px-2 py-0.5 font-mono text-meta text-muted">
							<Wrench {...uiIcon(14)} />
							<span>{call.name}</span>
						</span>
					))}
				</div>
			)}
			{text && <Markdown text={text} />}
			{errorTextVal && <p className="text-meta text-red">{errorTextVal}</p>}
		</div>
	);
}

export function BotChatTab({
	bot,
	cloudClient,
	conversations = [],
	selectedConversationId,
	onSelectConversation,
	onConversationCreated,
	projects,
	grantedProjectIds,
	sseSupported = false,
	hostNode,
	providers = [],
	clientRole,
	availableCommands,
	onConnectProvider,
	onSpawnChat,
}: BotChatTabProps) {
	const api = useContext(ApiContext);
	const cloudApi = useMemo(() => cloudClient ?? (api ? new CloudApiClient(api) : null), [api, cloudClient]);
	const projectSelectId = useId();

	const [prefs, setPrefs] = useState(() => loadModelPreferences());
	const initialSelection = resolveBotChatModelSelection(bot.defaultModel, providers, prefs.lastModel);
	const [provider, setProvider] = useState<string | undefined>(() => initialSelection.provider);
	const [modelId, setModelId] = useState<string | undefined>(() => initialSelection.modelId);
	const userPickedModelRef = useRef(false);

	// Re-resolve initial selection once Cloud model catalog arrives asynchronously (unless owner already picked one).
	useEffect(() => {
		if (userPickedModelRef.current || providers.length === 0) return;
		const resolved = resolveBotChatModelSelection(bot.defaultModel, providers, prefs.lastModel);
		if (resolved.provider !== provider || resolved.modelId !== modelId) {
			setProvider(resolved.provider);
			setModelId(resolved.modelId);
		}
	}, [bot.defaultModel, modelId, prefs.lastModel, provider, providers]);
	const [thinking, setThinking] = useState<AgentThinkingLevel | undefined>(() =>
		isThinkingLevel(bot.defaultThinking) ? bot.defaultThinking : isThinkingLevel(prefs.lastThinking) ? prefs.lastThinking : "medium",
	);
	const [serviceTier, setServiceTier] = useState<ServiceTier | undefined>(() => prefs.lastServiceTier);
	const [responseLanguage, setResponseLanguage] = useDraftLanguage();

	const [uncontrolledConvId, setUncontrolledConvId] = useState<string | undefined>(undefined);
	const [localCreatedConvs, setLocalCreatedConvs] = useState<BotConversationSummary[]>([]);
	const [selectedProjectId, setSelectedProjectId] = useState<string>("");

	const [activeConvDetail, setActiveConvDetail] = useState<CloudConversationDetail | null>(null);
	const [entries, setEntries] = useState<CloudMessageEntry[]>([]);
	const [optimisticUserText, setOptimisticUserText] = useState<string | null>(null);
	const [streamingText, setStreamingText] = useState("");
	const [loadingConv, setLoadingConv] = useState(false);
	const [sending, setSending] = useState(false);
	const [stopping, setStopping] = useState(false);
	const [chatError, setChatError] = useState<string | undefined>();

	const activeConvId = selectedConversationId !== undefined ? selectedConversationId : uncontrolledConvId;
	const setActiveConvId = useCallback(
		(next: string | undefined) => {
			setUncontrolledConvId(next);
			onSelectConversation?.(next);
		},
		[onSelectConversation],
	);

	// Merge server detail.conversations with any conversations created locally in this session.
	const allConversations = useMemo(() => {
		const map = new Map<string, BotConversationSummary>();
		for (const c of conversations) {
			if (c?.id) map.set(c.id, c);
		}
		for (const c of localCreatedConvs) {
			if (c?.id) map.set(c.id, { ...map.get(c.id), ...c });
		}
		if (activeConvDetail?.id) {
			map.set(activeConvDetail.id, {
				...map.get(activeConvDetail.id),
				id: activeConvDetail.id,
				name: activeConvDetail.name,
				status: activeConvDetail.status,
				projectId: activeConvDetail.projectId ?? null,
				ownerKind: activeConvDetail.ownerKind,
				botId: activeConvDetail.botId ?? bot.id,
				updatedAt: activeConvDetail.updatedAt,
				createdAt: activeConvDetail.createdAt,
				lastTurnAt: activeConvDetail.lastTurnAt ?? null,
				lastError: activeConvDetail.lastError ?? null,
			});
		}
		return [...map.values()].sort(
			(a, b) => (b.lastTurnAt ?? b.updatedAt ?? b.createdAt ?? 0) - (a.lastTurnAt ?? a.updatedAt ?? a.createdAt ?? 0),
		);
	}, [activeConvDetail, bot.id, conversations, localCreatedConvs]);

	const effectiveProvider = useMemo(() => {
		if (provider) return provider;
		if (!modelId) return undefined;
		return lookupProviderForModelId(modelId, providers);
	}, [modelId, provider, providers]);

	const effectiveProjectIds = useMemo(
		() => grantedProjectIds ?? bot.projectIds ?? [],
		[bot.projectIds, grantedProjectIds],
	);
	const projectItems = useMemo(() => {
		const items: Array<{ value: string; label: string }> = [{ value: "", label: "No project scope" }];
		for (const pid of effectiveProjectIds) {
			items.push({ value: pid, label: resolveProjectName(projects, pid) });
		}
		return items;
	}, [effectiveProjectIds, projects]);

	const entriesRef = useRef(entries);
	entriesRef.current = entries;
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const activeConvIdRef = useRef<string | undefined>(activeConvId);
	const convEpochRef = useRef(0);
	if (activeConvIdRef.current !== activeConvId) {
		activeConvIdRef.current = activeConvId;
		convEpochRef.current += 1;
	}

	const refreshActiveConversation = useCallback(
		async (convId: string, opts?: { silent?: boolean; expectedEpoch?: number }) => {
			if (!cloudApi) return;
			const reqEpoch = opts?.expectedEpoch ?? convEpochRef.current;
			if (activeConvIdRef.current !== convId) return;
			if (!opts?.silent) setLoadingConv(true);
			try {
				const [conv, page] = await Promise.all([
					cloudApi.getConversation(convId),
					cloudApi.listMessages(convId, { limit: 100 }),
				]);
				if (!mountedRef.current || activeConvIdRef.current !== convId || convEpochRef.current !== reqEpoch) {
					return;
				}
				setActiveConvDetail(conv);
				setEntries((prev) => mergeEntries(prev, page.items));
				if (page.items.length > 0) setOptimisticUserText(null);
			} catch (failure) {
				if (!mountedRef.current || activeConvIdRef.current !== convId || convEpochRef.current !== reqEpoch) {
					return;
				}
				setChatError(errorText(failure));
			} finally {
				if (mountedRef.current && activeConvIdRef.current === convId && convEpochRef.current === reqEpoch && !opts?.silent) {
					setLoadingConv(false);
				}
			}
		},
		[cloudApi],
	);

	// Load transcript when switching to an existing Cloud Conversation.
	useEffect(() => {
		setChatError(undefined);
		setStreamingText("");
		setOptimisticUserText(null);
		setLoadingConv(false);
		if (!activeConvId) {
			setActiveConvDetail(null);
			setEntries([]);
			return;
		}
		const targetEpoch = convEpochRef.current;
		setEntries([]);
		setActiveConvDetail(null);
		if (cloudApi) {
			void refreshActiveConversation(activeConvId, { expectedEpoch: targetEpoch });
		}
	}, [activeConvId, cloudApi, refreshActiveConversation]);

	const activeStatus = activeConvDetail?.status ?? allConversations.find((c) => c.id === activeConvId)?.status;
	const isActiveTurn = activeStatus === "running" || activeStatus === "queued";
	const isActiveTurnRef = useRef(isActiveTurn);
	isActiveTurnRef.current = isActiveTurn;
	const activeSummaryRef = useRef<BotConversationSummary | undefined>(undefined);
	activeSummaryRef.current = activeConvId ? allConversations.find((c) => c.id === activeConvId) : undefined;

	// Live turn updates via SSE (when enabled) or bounded polling while running/queued.
	useEffect(() => {
		if (!activeConvId || !cloudApi) return;
		const subConvId = activeConvId;
		const subEpoch = convEpochRef.current;
		let closed = false;
		const isCurrent = () =>
			!closed && mountedRef.current && activeConvIdRef.current === subConvId && convEpochRef.current === subEpoch;

		if (sseSupported) {
			const sub = cloudApi.subscribeEvents(subConvId, {
				sseSupported: true,
				getAfterEntry: () => entriesRef.current[entriesRef.current.length - 1]?.id,
				isActiveRun: () => isActiveTurnRef.current,
				onEvent: (evt) => {
					if (!isCurrent()) return;
					const payload = evt.data && typeof evt.data === "object" ? (evt.data as Record<string, unknown>) : undefined;

					if (evt.event === "snapshot" && payload) {
						const live = extractLiveStreamFromSnapshot(payload);
						setStreamingText(live.text);
						if (typeof payload.status === "string" || "lastError" in payload) {
							const snapStatus = typeof payload.status === "string" ? (payload.status as CloudConversationDetail["status"]) : undefined;
							const snapLastError =
								"lastError" in payload
									? typeof payload.lastError === "string"
										? payload.lastError
										: null
									: undefined;
							setActiveConvDetail((cur) => {
								if (!cur) return cur;
								return {
									...cur,
									...(snapStatus ? { status: snapStatus } : {}),
									...(snapLastError !== undefined ? { lastError: snapLastError } : {}),
								};
							});
						}
						return;
					}

					if (evt.event === "message_start") {
						setStreamingText("");
						return;
					}

					if (
						(evt.event === "message_update" || evt.event === "text_delta" || evt.event === "delta") &&
						payload
					) {
						const subEvt =
							payload.assistantMessageEvent && typeof payload.assistantMessageEvent === "object"
								? (payload.assistantMessageEvent as Record<string, unknown>)
								: undefined;
						const deltaKind =
							typeof payload.kind === "string"
								? payload.kind
								: typeof subEvt?.type === "string"
									? subEvt.type
									: typeof payload.type === "string" && payload.type !== "message_update"
										? payload.type
										: evt.event;
						const delta =
							typeof subEvt?.delta === "string"
								? subEvt.delta
								: typeof payload.delta === "string"
									? payload.delta
									: "";
						if (delta && (deltaKind === "text_delta" || deltaKind === "delta")) {
							setStreamingText((prev) => prev + delta);
						}
						return;
					}

					if (evt.event === "entry_appended" && payload?.entry) {
						const normalized = normalizeCloudMessageEntry(payload.entry);
						if (normalized) {
							setEntries((prev) => mergeEntries(prev, [normalized]));
							setOptimisticUserText(null);
						}
						return;
					}

					if (
						evt.event === "turn_end" ||
						evt.event === "message_end" ||
						evt.event === "agent_end" ||
						evt.event === "agent_settled"
					) {
						setStreamingText("");
						if (payload?.entry) {
							const normalized = normalizeCloudMessageEntry(payload.entry);
							if (normalized) {
								setEntries((prev) => mergeEntries(prev, [normalized]));
								setOptimisticUserText(null);
							}
						}
						void refreshActiveConversation(subConvId, { silent: true, expectedEpoch: subEpoch });
						return;
					}

					if ((evt.event === "status" || evt.event === "state" || evt.event === "cloud_conv_status") && payload) {
						const nextStatus =
							typeof payload.status === "string" ? (payload.status as CloudConversationDetail["status"]) : undefined;
						const hasLastError = "lastError" in payload;
						const nextLastError = hasLastError
							? typeof payload.lastError === "string"
								? payload.lastError
								: null
							: undefined;
						if (nextStatus || hasLastError) {
							setActiveConvDetail((cur) => {
								const base: CloudConversationDetail | null =
									cur ??
									(activeSummaryRef.current
										? {
												id: subConvId,
												sessionId: activeSummaryRef.current.sessionId ?? "",
												name: activeSummaryRef.current.name ?? null,
												lifecycleState: (activeSummaryRef.current.lifecycleState ?? "active") as CloudConversationDetail["lifecycleState"],
												dataAccessMode: "unrestricted",
												ownerKind: (activeSummaryRef.current.ownerKind ?? "bot_persistent") as CloudConversationDetail["ownerKind"],
												botId: activeSummaryRef.current.botId ?? bot.id,
												projectId: activeSummaryRef.current.projectId ?? null,
												tools: { memory: true, web: false, mcp: false },
												pinned: false,
												archived: false,
												status: (nextStatus ?? activeSummaryRef.current.status ?? "idle") as CloudConversationDetail["status"],
												archiveState: "ok",
												createdAt: activeSummaryRef.current.createdAt ?? Date.now(),
												updatedAt: Date.now(),
												lastTurnAt: activeSummaryRef.current.lastTurnAt ?? null,
												lastError: nextLastError ?? activeSummaryRef.current.lastError ?? null,
											}
										: null);
								if (!base) return cur;
								return {
									...base,
									...(nextStatus ? { status: nextStatus } : {}),
									...(nextLastError !== undefined ? { lastError: nextLastError } : {}),
								};
							});
						}
						if (nextStatus && nextStatus !== "running" && nextStatus !== "queued") {
							setStreamingText("");
							void refreshActiveConversation(subConvId, { silent: true, expectedEpoch: subEpoch });
						}
					}
				},
				onResync: () => {
					if (!isCurrent()) return;
					void refreshActiveConversation(subConvId, { silent: true, expectedEpoch: subEpoch });
				},
			});
			return () => {
				closed = true;
				sub.close();
			};
		}
		if (!isActiveTurn) return;
		const timer = setInterval(() => {
			if (!isCurrent()) return;
			void refreshActiveConversation(subConvId, { silent: true, expectedEpoch: subEpoch });
		}, CLOUD_POLL_INTERVAL_MS);
		return () => {
			closed = true;
			clearInterval(timer);
		};
	}, [activeConvId, bot.id, cloudApi, isActiveTurn, refreshActiveConversation, sseSupported]);

	const paused = isBotPaused(bot);
	const preset = resolveBotPreset(bot);
	const draftNodeId = hostNode?.info.id ?? CLOUD_NODE_ID;

	const handleSubmitDraft = async (payload: ComposerSubmitPayload) => {
		setSending(true);
		setChatError(undefined);
		try {
			if (cloudApi) {
				const images = toCloudImages(payload.images);
				const created = await cloudApi.createConversation({
					ownerKind: "bot_persistent",
					botId: bot.id,
					...(selectedProjectId ? { projectId: selectedProjectId } : {}),
					...(effectiveProvider && modelId ? { provider: effectiveProvider, model: modelId } : modelId ? { model: modelId } : {}),
					...(thinking ? { thinking } : {}),
					...(serviceTier ? { serviceTier } : {}),
					...(responseLanguage ? { language: responseLanguage } : {}),
				});
				const summary: BotConversationSummary = {
					id: created.id,
					sessionId: created.sessionId,
					name: created.name,
					lifecycleState: created.lifecycleState,
					status: created.status,
					projectId: created.projectId ?? null,
					ownerKind: created.ownerKind ?? "bot_persistent",
					botId: created.botId ?? bot.id,
					createdAt: created.createdAt,
					updatedAt: created.updatedAt,
					lastTurnAt: created.lastTurnAt ?? null,
					lastError: created.lastError ?? null,
				};
				setLocalCreatedConvs((prev) => [summary, ...prev.filter((c) => c.id !== created.id)]);
				onConversationCreated?.(created);
				activeConvIdRef.current = created.id;
				convEpochRef.current += 1;
				const createdEpoch = convEpochRef.current;
				setOptimisticUserText(payload.message);
				setActiveConvId(created.id);
				const sendRes = await cloudApi.sendMessage(created.id, {
					requestId: payload.messageId || generateCloudRequestId(),
					message: payload.message,
					delivery: "prompt",
					...(images.length > 0 ? { images } : {}),
				});
				if (!mountedRef.current || activeConvIdRef.current !== created.id || convEpochRef.current !== createdEpoch) {
					return;
				}
				setActiveConvDetail((cur) => ({
					...(cur ?? created),
					status: sendRes.status ?? "running",
				}));
				await refreshActiveConversation(created.id, { silent: true, expectedEpoch: createdEpoch });
				return;
			}
			if (onSpawnChat) {
				await onSpawnChat({
					message: payload.message,
					...(payload.images.length > 0 ? { images: payload.images } : {}),
					...(payload.messageId ? { messageId: payload.messageId } : {}),
					...(selectedProjectId ? { projectId: selectedProjectId } : {}),
					...(effectiveProvider && modelId ? { provider: effectiveProvider, model: modelId } : modelId ? { model: modelId } : {}),
					...(thinking ? { thinking } : {}),
					...(serviceTier ? { serviceTier } : {}),
					...(responseLanguage ? { language: responseLanguage } : {}),
				});
				return;
			}
			throw new Error("Cloud conversation client is not available.");
		} catch (failure) {
			setOptimisticUserText(null);
			setChatError(errorText(failure));
			throw failure;
		} finally {
			setSending(false);
		}
	};

	const handleSubmitFollowUp = async (payload: ComposerSubmitPayload) => {
		if (!activeConvId || !cloudApi) return;
		const targetConvId = activeConvId;
		const targetEpoch = convEpochRef.current;
		setSending(true);
		setChatError(undefined);
		setOptimisticUserText(payload.message);
		try {
			const images = toCloudImages(payload.images);
			const res = await cloudApi.sendMessage(targetConvId, {
				requestId: payload.messageId || generateCloudRequestId(),
				message: payload.message,
				delivery: isActiveTurn ? payload.delivery : "prompt",
				...(images.length > 0 ? { images } : {}),
			});
			if (!mountedRef.current || activeConvIdRef.current !== targetConvId || convEpochRef.current !== targetEpoch) {
				return;
			}
			if (res.status) {
				setActiveConvDetail((cur) => (cur ? { ...cur, status: res.status! } : cur));
			}
			await refreshActiveConversation(targetConvId, { silent: true, expectedEpoch: targetEpoch });
		} catch (failure) {
			if (mountedRef.current && activeConvIdRef.current === targetConvId && convEpochRef.current === targetEpoch) {
				setOptimisticUserText(null);
				setChatError(errorText(failure));
			}
			throw failure;
		} finally {
			if (mountedRef.current) setSending(false);
		}
	};

	const handleAbort = async () => {
		if (!activeConvId || !cloudApi) return;
		const targetConvId = activeConvId;
		const targetEpoch = convEpochRef.current;
		setStopping(true);
		setChatError(undefined);
		try {
			const res = await cloudApi.sendCommand(targetConvId, { type: "abort" });
			if (!mountedRef.current || activeConvIdRef.current !== targetConvId || convEpochRef.current !== targetEpoch) {
				return;
			}
			setActiveConvDetail((cur) => (cur ? { ...cur, status: res.status ?? "interrupted" } : cur));
			setStreamingText("");
			await refreshActiveConversation(targetConvId, { silent: true, expectedEpoch: targetEpoch });
		} catch (failure) {
			if (mountedRef.current && activeConvIdRef.current === targetConvId && convEpochRef.current === targetEpoch) {
				setChatError(errorText(failure));
			}
		} finally {
			if (mountedRef.current) setStopping(false);
		}
	};

	const composerCommonProps = {
		nodeId: draftNodeId,
		providers,
		provider: effectiveProvider,
		modelId,
		onSelectModel: (nextProvider: string, nextModelId: string, nextTier?: ServiceTier, nextThinking?: AgentThinkingLevel) => {
			userPickedModelRef.current = true;
			setProvider(nextProvider);
			setModelId(nextModelId);
			if (nextTier) setServiceTier(nextTier);
			if (nextThinking) setThinking(nextThinking);
			setPrefs((cur) =>
				saveLastSelection(
					{
						provider: nextProvider,
						modelId: nextModelId,
						...(nextTier ? { serviceTier: nextTier } : {}),
						...(nextThinking ? { thinking: nextThinking } : {}),
					},
					cur,
				),
			);
		},
		canManageProviders: clientRole === "admin",
		onConnectProvider,
		thinking,
		onThinkingChange: (nextThinking: AgentThinkingLevel) => {
			setThinking(nextThinking);
			setPrefs((cur) => saveLastSelection({ thinking: nextThinking }, cur));
		},
		serviceTier,
		onChangeServiceTier: (nextTier: ServiceTier) => {
			setServiceTier(nextTier);
			setPrefs((cur) => saveLastSelection({ serviceTier: nextTier }, cur));
		},
		...(responseLanguage ? { responseLanguage } : {}),
		onChangeResponseLanguage: setResponseLanguage,
		botPermissionMode: bot.permissionMode ?? presetToLegacyPermissionMode(preset),
		availableCommands,
		slashCommandKind: "agent" as const,
		sending,
		disabled: paused,
		error: chatError,
		onDismissError: () => setChatError(undefined),
		placeholder: paused ? `${bot.name} is paused — resume to send messages` : `Message ${bot.name}…`,
		modelPreferences: prefs,
		onModelPreferencesChange: setPrefs,
	};

	const activeSummary = activeConvId ? allConversations.find((c) => c.id === activeConvId) : undefined;
	const activeProjectName = resolveProjectName(projects, activeConvDetail?.projectId ?? activeSummary?.projectId);

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col" data-bot-chat-tab="">
			{/* Conversation switcher bar */}
			{(allConversations.length > 0 || activeConvId) && (
				<div
					className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-1.5"
					data-bot-chat-bar=""
				>
					<div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
						<button
							type="button"
							onClick={() => setActiveConvId(undefined)}
							data-bot-new-chat=""
							data-active={!activeConvId ? "true" : undefined}
							className={cx(
								"inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-2 text-meta font-medium transition-colors",
								!activeConvId ? "bg-soft text-ink" : "text-muted hover:bg-hover hover:text-ink",
							)}
						>
							<Plus {...uiIcon(14)} />
							<span>New chat</span>
						</button>
						{allConversations.map((conv) => {
							const selected = conv.id === activeConvId;
							const when = conv.lastTurnAt ?? conv.updatedAt ?? conv.createdAt;
							return (
								<button
									key={conv.id}
									type="button"
									onClick={() => setActiveConvId(conv.id)}
									data-bot-conv-item={conv.id}
									data-active={selected ? "true" : undefined}
									className={cx(
										"inline-flex h-6 max-w-[200px] shrink-0 items-center gap-1.5 rounded-sm px-2 text-meta transition-colors",
										selected ? "bg-soft font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink",
									)}
								>
									<span className="truncate">{sanitize(conv.name?.trim() || "Direct chat")}</span>
									{when && <span className="shrink-0 text-subtle tnum">{formatTimeAgo(when)}</span>}
								</button>
							);
						})}
					</div>

					{activeConvId && (
						<div className="flex shrink-0 items-center gap-1.5">
							{activeProjectName && (
								<span className="rounded-xs bg-soft px-1.5 py-0.5 text-meta text-muted">{sanitize(activeProjectName)}</span>
							)}
							{isActiveTurn && (
								<span className="inline-flex items-center gap-1.5 text-meta text-blue" data-bot-chat-running="">
									<WorkingRing size={14} />
									<span>{activeStatus === "queued" ? "Queued" : "Running"}</span>
								</span>
							)}
							{cloudApi && (
								<button
									type="button"
									aria-label="Refresh conversation"
									aria-busy={loadingConv || undefined}
									disabled={loadingConv}
									onClick={() => void refreshActiveConversation(activeConvId)}
									className="flex size-6 items-center justify-center rounded-sm text-muted hover:bg-hover hover:text-ink disabled:opacity-50"
									data-bot-chat-refresh=""
								>
									<RefreshCw {...uiIcon(14)} />
								</button>
							)}
							{isActiveTurn && cloudApi && (
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={stopping}
									onClick={() => void handleAbort()}
									data-bot-chat-stop=""
								>
									<Square {...uiIcon(14)} fill="currentColor" stroke="none" className="p-0.5" />
									<span>{stopping ? "Stopping…" : "Stop"}</span>
								</Button>
							)}
						</div>
					)}
				</div>
			)}

			{paused && (
				<div role="status" className="shrink-0 border-b border-line bg-yellow-soft px-4 py-2 text-meta text-yellow" data-bot-chat-paused="">
					<div className="mx-auto max-w-chat">
						{sanitize(bot.name)} is paused. Resume the bot in Identity to start new turns.
					</div>
				</div>
			)}

			{!activeConvId ? (
				<div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-y-auto scroll-stable px-5 py-8" data-bot-chat-draft="">
					<div className="mx-auto flex w-full max-w-chat flex-col gap-5">
						<div className="flex flex-col items-center space-y-2 text-center">
							<KubaiBotsEmptyHero size={44} />
							<h2 className="text-heading font-semibold text-ink">{sanitize(bot.name)}</h2>
							{bot.description && <p className="max-w-[520px] text-talk text-muted">{sanitize(bot.description)}</p>}
							<div className="flex flex-wrap items-center justify-center gap-2 pt-0.5 text-meta text-subtle">
								<span
									className="inline-flex items-center gap-1 rounded-xs bg-soft px-2 py-0.5 text-meta font-medium text-muted"
									data-bot-chat-preset={preset}
								>
									<Shield {...uiIcon(14)} />
									<span>{BOT_PRESET_LABEL[preset]}</span>
								</span>
								<span className="font-mono text-meta text-subtle">@{sanitize(bot.slug)}</span>
								<span className="inline-flex items-center gap-1.5 text-meta text-muted">
									<span className={cx("size-1.5 rounded-full", paused ? "bg-yellow-glyph" : "bg-green-glyph")} aria-hidden="true" />
									<span>Cloud</span>
								</span>
							</div>
						</div>

						{effectiveProjectIds.length > 0 && (
							<div className="flex items-center justify-center gap-2">
								<label htmlFor={projectSelectId} className="text-meta text-subtle">
									Project scope
								</label>
								<Select items={projectItems} value={selectedProjectId} onValueChange={(next) => setSelectedProjectId(next ?? "")}>
									<SelectTrigger id={projectSelectId} size="sm" className="w-[220px] text-ui" data-bot-chat-project="">
										<SelectValue className="data-placeholder:text-ink" />
									</SelectTrigger>
									<SelectContent>
										{projectItems.map((opt) => (
											<SelectItem key={opt.value || "__none__"} value={opt.value}>
												{opt.label}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}

						<ComposerDock
							{...composerCommonProps}
							draftPlace={{ node: draftNodeId, conversation: `bot:${bot.id}` }}
							onSubmit={handleSubmitDraft}
							autoFocus
						/>
					</div>
				</div>
			) : (
				<div className="flex min-h-0 min-w-0 flex-1 flex-col" data-bot-chat-active={activeConvId}>
					<div className="min-h-0 flex-1 overflow-y-auto scroll-stable px-5 py-5" data-bot-chat-transcript="">
						<div className="mx-auto flex w-full max-w-chat flex-col gap-4">
							{loadingConv && entries.length === 0 && !optimisticUserText && (
								<p className="text-talk text-subtle" role="status">
									Loading conversation…
								</p>
							)}
							{entries.map((entry) => (
								<BotChatTranscriptRow key={entry.id} entry={entry} />
							))}
							{optimisticUserText && (
								<div className="flex justify-end" data-bot-chat-message="user" data-bot-chat-optimistic="">
									<div className="max-w-[82%] rounded-md bg-soft px-3.5 py-2 text-read whitespace-pre-wrap break-words text-ink">
										{optimisticUserText}
									</div>
								</div>
							)}
							{streamingText && (
								<div className="min-w-0 text-read text-ink" data-bot-chat-streaming="">
									<Markdown text={streamingText} />
								</div>
							)}
							{isActiveTurn && !streamingText && (
								<div className="flex items-center gap-2 text-meta text-muted" role="status">
									<WorkingRing size={14} />
									<span>{sanitize(bot.name)} is thinking…</span>
								</div>
							)}
							{activeConvDetail?.lastError && (
								<p role="alert" className="rounded-sm bg-red-soft px-3 py-2 text-meta text-red">
									{activeConvDetail.lastError}
								</p>
							)}
						</div>
					</div>

					<div className="shrink-0 px-5 pb-4 pt-2">
						<div className="mx-auto w-full max-w-chat">
							<ComposerDock
								{...composerCommonProps}
								draftPlace={{ node: draftNodeId, conversation: `bot:${bot.id}:${activeConvId}` }}
								running={isActiveTurn}
								onAbort={() => void handleAbort()}
								onSubmit={handleSubmitFollowUp}
							/>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
