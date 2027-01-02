/**
 * The chat of one Bot: a draft, or one conversation. The bar above it (title, state, New chat) belongs to the canvas.
 * Everything that belongs to one conversation lives in `ConversationPane`, which is mounted anew for each of them, so an
 * answer that arrives late has nowhere to go.
 */
import { Square } from "lucide-react";
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { uiIcon } from "../../../components/icons";
import { Button } from "../../../components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui/select";
import {
	ApiContext,
	ApiError,
	type AttentionItemDetailResponse,
	apiErrorCode,
	type BotConversationSummary,
	type CloudBotRecord,
	type LogicalProject,
} from "../../../lib/api";
import {
	CLOUD_NODE_ID,
	CloudApiClient,
	type CloudConversationDetail,
	type CloudConversationSummary,
	type CloudImageAttachment,
	type CloudMessageEntry,
	type CreateCloudConversationRequest,
	extractLiveStreamFromSnapshot,
	generateCloudRequestId,
	cloudStorageCapacityOf,
	isCloudConversationDeletedError,
	isCloudStorageFullError,
	normalizeCloudMessageEntry,
	type PatchCloudConversationRequest,
} from "../../../lib/cloud";
import { buildCloudCarryOver, lookBackForCloudSummary } from "../../../cloud/carryOver";
import { CloudStorageNotice, CLOUD_STORAGE_WARNING_RATIO } from "../../../cloud/CloudStorageNotice";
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
	type AttentionItem,
	type AttentionResolveRequest,
	type AttentionUpdated,
	type ClientRole,
	type ServiceTier,
	type StopTaskTarget,
	sanitize,
} from "../../contract";
import { cloudUsageTelemetry } from "../../../cloud/usage";
import { type DraftPlace, useHasDraft, useMessageDrafts } from "../../message-drafts";
import type { AgentMutationMeta } from "../../optimistic-ledger";
import { AttentionQuestion } from "../AttentionQuestion";
import { ComposerDock, type ComposerDockProps, type ComposerSubmitPayload } from "../ComposerDock";
import {
	type HarnessModelProvider,
	isThinkingLevel,
	loadModelPreferences,
	type ModelSelection,
	parseModelKey,
	saveLastSelection,
} from "../modelPreferences";
import { useDraftLanguage } from "../threadCanvasHooks";
import { type LiveAgentRef } from "../../../rich/LiveLinks";
import { BotTranscript, ownerTextOf, PendingOwnerMessage } from "./BotTranscript";
import {
	agentsOfConversation,
	type BotAttentionFeed,
	type ControlledAgent,
	homeIdempotencyKey,
	homeLogicalKey,
	isWorkingConversation,
	resolveHomeConversation,
} from "./botActivity";
import { errorText, isBotPaused, resolveProjectName } from "./types";
import { WaitingForAgents } from "./WaitingForAgents";

const CLOUD_POLL_INTERVAL_MS = 1_500;
const NO_AGENTS: readonly ControlledAgent[] = [];
const NO_CONVERSATIONS: readonly BotConversationSummary[] = [];
const NO_PROVIDERS: readonly HarnessModelProvider[] = [];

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
	/** Known conversations of this Bot. The open one gives its state until its detail has loaded. */
	conversations?: readonly BotConversationSummary[];
	/** The open conversation, or none for a draft. The caller owns it when it passes `onSelectConversation`. */
	selectedConversationId?: string;
	onSelectConversation?: (convId: string | undefined) => void;
	onConversationCreated?: (conv: CloudConversationSummary) => void;
	/** The open conversation as the server has it now: its title, state and time change while it is open. */
	onConversationUpdated?: (summary: BotConversationSummary) => void;
	/** Agents that Bots control on the connected machines; those of the open conversation stand above the composer. */
	agents?: readonly ControlledAgent[];
	/** Every Agent this client knows, by id, for live links in Bot answers. */
	liveAgents?: ReadonlyMap<string, LiveAgentRef>;
	/** Live node list used to reflect real machine online state on `agent_question` cards. */
	nodes?: readonly NodeView[];
	onOpenAgent?: (nodeId: string, agentId: string) => void;
	/** The chat behind `Chat`, once it exists; found among `conversations` when left out. */
	homeConversationId?: string;
	/** What the draft becomes: the Bot's one home chat, or a chat of its own. */
	draftIntent?: "home" | "new";
	/** Workspace logical Projects used to resolve project names in the scope picker. */
	projects?: readonly LogicalProject[];
	/** Authoritative granted project IDs for this Bot (defaults to `bot.projectIds`). */
	grantedProjectIds?: readonly string[];
	/** Enables SSE streaming when server advertises SSE; otherwise polls while a turn is active. */
	sseSupported?: boolean;
	/** The live attention feed, for question cards in the chat and closing open questions on a typed reply. */
	attention?: BotAttentionFeed | undefined;
	/** Subscribes to `attention_updated` frames so delivery status (`Sending`) clears without a reload. */
	onAttentionUpdated?: ((listener: (event: AttentionUpdated) => void) => () => void) | undefined;
	/** Subscribes to WebSocket reconnects so missed `attention_updated` frames (e.g. `Sending`) refresh. */
	onAttentionReconnect?: ((listener: () => void) => () => void) | undefined;
	/** Resolves an attention item (e.g. `attentionCtrl.resolve`); falls back to `ApiContext` when omitted. */
	onResolveAttention?: ((itemId: string, req: AttentionResolveRequest) => Promise<unknown>) | undefined;
	/** Reads one attention item by id when absent from the live feed; falls back to `ApiContext` when omitted. */
	onGetAttention?: ((itemId: string) => Promise<AttentionItemDetailResponse>) | undefined;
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

function toSummary(conv: CloudConversationSummary, botId: string): BotConversationSummary {
	return {
		id: conv.id,
		sessionId: conv.sessionId,
		name: conv.name ?? null,
		lifecycleState: conv.lifecycleState,
		archived: conv.archived,
		status: conv.status,
		projectId: conv.projectId ?? null,
		ownerKind: conv.ownerKind ?? "bot_persistent",
		botId: conv.botId ?? botId,
		...(conv.trustClass ? { trustClass: conv.trustClass } : {}),
		logicalKey: conv.logicalKey ?? null,
		createdAt: conv.createdAt,
		updatedAt: conv.updatedAt,
		lastTurnAt: conv.lastTurnAt ?? null,
		lastError: conv.lastError ?? null,
	};
}

/** Why the owner cannot write here, or undefined when they can. */
function readOnlyReason(conv: BotConversationSummary | CloudConversationSummary | undefined): string | undefined {
	if (!conv) return undefined;
	if (conv.archived) return "This chat is archived. You can read it, but not reply.";
	switch (conv.lifecycleState) {
		case "released":
			return "This run has ended. You can read it, but not reply.";
		case "sealed":
			return "This chat is sealed. You can read it, but not reply.";
		case "deleting":
			return "This chat is being deleted.";
	}
	if ("sealPending" in conv && conv.sealPending) return "This chat is being sealed. You can read it, but not reply.";
	return undefined;
}

// ---------------------------------------------------------------------------
// The home chat
// ---------------------------------------------------------------------------

type CloudHomeApi = Pick<CloudApiClient, "listConversations" | "createConversation">;

async function findHomeConversation(cloudApi: CloudHomeApi, botId: string): Promise<CloudConversationSummary | undefined> {
	const found: CloudConversationSummary[] = [];
	const home = () => {
		const match = resolveHomeConversation(botId, found);
		return match && found.find((conv) => conv.id === match.id);
	};
	let cursor: string | undefined;
	do {
		const page = await cloudApi.listConversations({ owner: "bot", archived: false, ...(cursor ? { cursor } : {}) });
		found.push(...page.items.filter((conv) => conv.botId === botId));
		if (home()?.logicalKey === homeLogicalKey(botId)) break;
		cursor = page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : undefined;
	} while (cursor);
	return home();
}

/**
 * The one chat behind `Chat`. Another tab or the server may have created it since the list was loaded, so the server is
 * asked again right before creating, and every tab sends the same idempotency key.
 */
async function openHomeConversation(
	cloudApi: CloudHomeApi,
	botId: string,
	settings: CreateCloudConversationRequest,
): Promise<{ conv: CloudConversationSummary; created: boolean }> {
	const existing = await findHomeConversation(cloudApi, botId);
	if (existing) return { conv: existing, created: false };
	const body = { ...settings, logicalKey: homeLogicalKey(botId) };
	try {
		const conv = await cloudApi.createConversation(body, { idempotencyKey: homeIdempotencyKey(botId) });
		// The key can also answer with the chat it created before, which the owner has archived or sealed since.
		if (!readOnlyReason(conv)) return { conv, created: true };
	} catch (failure) {
		if (!isCloudConversationDeletedError(failure)) {
			const code = apiErrorCode(failure);
			if (code !== "idempotency_conflict" && code !== "idempotency_expired") throw failure;
			const winner = await findHomeConversation(cloudApi, botId);
			if (winner) return { conv: winner, created: false };
		}
	}
	// The fixed key is spent on a chat that is gone. The server keeps it for a day.
	return { conv: await cloudApi.createConversation(body), created: true };
}

// ---------------------------------------------------------------------------
// One conversation
// ---------------------------------------------------------------------------

type ConversationConfig = Pick<PatchCloudConversationRequest, "provider" | "model" | "thinking" | "serviceTier" | "language">;

const configOf = (conv: CloudConversationSummary) => ({
	configRevision: conv.configRevision,
	provider: conv.provider,
	model: conv.model,
	thinking: conv.thinking,
	serviceTier: conv.serviceTier,
	language: conv.language,
});

/** A read that began before a settings change must not bring the old settings back. */
function withNewerConfig(cur: CloudConversationDetail | null, next: CloudConversationDetail): CloudConversationDetail {
	if (cur?.configRevision === undefined || next.configRevision === undefined || cur.configRevision <= next.configRevision) return next;
	return { ...next, ...configOf(cur) } as CloudConversationDetail;
}

interface PendingMessage {
	text: string;
	/** The last entry before it. Unknown when the conversation was not loaded yet. */
	after?: number;
}

/** What a draft hands over to the conversation it opened. */
interface OpenedConversation {
	detail: CloudConversationDetail;
	pending?: PendingMessage;
}

type SharedComposerProps = Omit<ComposerDockProps, "onSubmit">;

/**
 * Where the unsent text of a chat is kept. Home has one place for its whole life, before and after its conversation exists,
 * so the text stays when another tab, the server or a first message that fails brings the conversation into being.
 */
function draftConversation(botId: string, chat: "home" | "new" | { id: string }): string {
	if (chat === "new") return `bot:${botId}`;
	return `bot:${botId}:${chat === "home" ? "home" : chat.id}`;
}

/** What was kept under the id of the conversation, by an earlier version or before it was known to be Home, goes to Home. */
function useHomeDraftTakeover(
	node: string,
	botId: string,
	homeId: string | undefined,
	paused = false,
	pausedRef?: { current: boolean },
): void {
	const drafts = useMessageDrafts();
	const from = draftConversation(botId, homeId ? { id: homeId } : "home");
	const to = draftConversation(botId, "home");
	const left = useHasDraft(node, from) && from !== to;
	useLayoutEffect(() => {
		if (left && !paused && !pausedRef?.current) {
			void drafts?.takeOver({ node, conversation: from }, { node, conversation: to });
		}
	}, [drafts, from, left, node, paused, pausedRef, to]);
}

interface ConversationPaneProps {
	bot: CloudBotRecord;
	conversationId: string;
	cloudApi: CloudApiClient | null;
	summary: BotConversationSummary | undefined;
	opened: OpenedConversation | undefined;
	onOpenedTaken: () => void;
	sseSupported: boolean;
	halted: boolean;
	providers: readonly HarnessModelProvider[];
	composer: SharedComposerProps;
	draftPlace: DraftPlace;
	/** Takes the answer whether the owner wrote in the draft that this conversation replaces. */
	takeFocus: () => boolean;
	agents: readonly ControlledAgent[];
	liveAgents: ReadonlyMap<string, LiveAgentRef> | undefined;
	nodes: readonly NodeView[] | undefined;
	onOpenAgent: ((nodeId: string, agentId: string) => void) | undefined;
	attention: BotAttentionFeed | undefined;
	onAttentionUpdated: ((listener: (event: AttentionUpdated) => void) => () => void) | undefined;
	onAttentionReconnect: ((listener: () => void) => () => void) | undefined;
	onResolveAttention: ((itemId: string, req: AttentionResolveRequest) => Promise<unknown>) | undefined;
	onGetAttention: ((itemId: string) => Promise<AttentionItemDetailResponse>) | undefined;
	onConversationUpdated: ((summary: BotConversationSummary) => void) | undefined;
	onContinueInNewChat: (source: CloudConversationDetail, carryOver: string) => Promise<void>;
}

function ChatQuestionCard({
	itemId,
	fallbackText,
	attention,
	nodes,
	onAttentionUpdated,
	onAttentionReconnect,
	onResolveAttention,
	onGetAttention,
	onOpenAgent,
	onFocusComposer,
}: {
	itemId: string;
	fallbackText?: string | undefined;
	attention: BotAttentionFeed | undefined;
	nodes: readonly NodeView[] | undefined;
	onAttentionUpdated: ((listener: (event: AttentionUpdated) => void) => () => void) | undefined;
	onAttentionReconnect: ((listener: () => void) => () => void) | undefined;
	onResolveAttention: ((itemId: string, req: AttentionResolveRequest) => Promise<unknown>) | undefined;
	onGetAttention: ((itemId: string) => Promise<AttentionItemDetailResponse>) | undefined;
	onOpenAgent: ((nodeId: string, agentId: string) => void) | undefined;
	onFocusComposer: (() => void) | undefined;
}) {
	const api = useContext(ApiContext);
	const fetchItem = useMemo(
		() => onGetAttention ?? (api ? (id: string) => api.getAttention(id) : undefined),
		[api, onGetAttention],
	);
	const resolveItem = useMemo(
		() => onResolveAttention ?? (api ? (id: string, req: AttentionResolveRequest) => api.resolveAttention(id, req) : undefined),
		[api, onResolveAttention],
	);

	const liveItem = attention?.items.find((entry) => entry.itemId === itemId);
	const lostEntry = attention?.lost?.find((entry) => entry.item.itemId === itemId);
	const [fetched, setFetched] = useState<AttentionItem | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [gone, setGone] = useState(false);

	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const seqRef = useRef(0);
	const fetchedOnceRef = useRef(false);
	const wasLiveRef = useRef(Boolean(liveItem));

	const load = useCallback(async () => {
		if (!fetchItem) return;
		seqRef.current += 1;
		const seq = seqRef.current;
		setLoading(true);
		setLoadError(null);
		try {
			const res = await fetchItem(itemId);
			if (!mountedRef.current || seq !== seqRef.current) return;
			setFetched(res.item);
			setGone(false);
			setLoadError(null);
		} catch (failure) {
			if (!mountedRef.current || seq !== seqRef.current) return;
			if (failure instanceof ApiError && failure.status === 404) {
				setGone(true);
				setFetched(null);
				setLoadError(null);
			} else {
				setLoadError(errorText(failure));
			}
		} finally {
			if (mountedRef.current && seq === seqRef.current) setLoading(false);
		}
	}, [fetchItem, itemId]);

	// Read once when the question is not in the live feed (e.g. a closed question after reload),
	// and once again if it leaves the live feed while we still hold an open snapshot.
	useEffect(() => {
		const hadLive = wasLiveRef.current;
		wasLiveRef.current = Boolean(liveItem);
		if (liveItem || lostEntry || gone || attention?.loading) return;
		if (!fetchItem) return;
		if (fetched === null && !fetchedOnceRef.current) {
			fetchedOnceRef.current = true;
			void load();
		} else if (hadLive && (fetched?.state === "open" || fetched?.state === "with_bot")) {
			void load();
		}
	}, [attention?.loading, fetchItem, fetched, gone, liveItem, load, lostEntry]);

	// Refresh on every `attention_updated` for this question, even when `attentionSeq` did not rise (delivery settle).
	useEffect(() => {
		if (!onAttentionUpdated || !fetchItem) return;
		return onAttentionUpdated((event) => {
			if (event.itemId !== itemId) return;
			fetchedOnceRef.current = true;
			void load();
		});
	}, [fetchItem, itemId, load, onAttentionUpdated]);

	let shownItem: AttentionItem | undefined;
	if (lostEntry) {
		shownItem = lostEntry.item;
	} else if (liveItem && fetched) {
		const liveNewer = liveItem.projRev > fetched.projRev || liveItem.attentionSeq > fetched.attentionSeq;
		shownItem = liveNewer ? liveItem : fetched;
	} else {
		shownItem = liveItem ?? fetched ?? undefined;
	}

	const shownItemRef = useRef(shownItem);
	shownItemRef.current = shownItem;

	// Re-read on reconnect if this card is still open, Sending, or unloaded (recovers from a missed attention_updated frame).
	useEffect(() => {
		if (!onAttentionReconnect || !fetchItem) return;
		return onAttentionReconnect(() => {
			const cur = shownItemRef.current;
			if (!cur || cur.state === "open" || cur.state === "with_bot" || cur.state === "answered" || cur.delivery === "pending") {
				fetchedOnceRef.current = true;
				void load();
			}
		});
	}, [fetchItem, load, onAttentionReconnect]);

	if (gone && !liveItem && !lostEntry) {
		if (!fallbackText) return null;
		return (
			<div
				className="rounded-sm border border-line bg-soft px-4 py-3 text-ui whitespace-pre-wrap text-muted [overflow-wrap:anywhere]"
				data-bot-chat-question-gone={itemId}
			>
				{sanitize(fallbackText)}
			</div>
		);
	}

	const placeholder: AttentionItem = {
		id: itemId,
		itemId,
		kind: "bot_question",
		source: "conv",
		state: "open",
		priority: "normal",
		attentionSeq: 0,
		projRev: 1,
		createdAt: 0,
		updatedAt: 0,
	};

	if (!shownItem) {
		if (!loading && !loadError && !attention?.loading) return null;
		return (
			<div className="rounded-sm border border-line bg-soft px-4 py-3" data-bot-chat-question={itemId}>
				<AttentionQuestion
					item={placeholder}
					from="chat"
					loading={loading || Boolean(attention?.loading)}
					loadError={loadError}
					onRetry={() => void load()}
				/>
			</div>
		);
	}

	const isOpenOrLost =
		Boolean(lostEntry) || shownItem.state === "open" || (shownItem.kind === "agent_question" && shownItem.state === "with_bot");
	const handleResolve = resolveItem
		? async (id: string, req: AttentionResolveRequest) => {
				const res = await resolveItem(id, req);
				if (mountedRef.current && res && typeof res === "object" && "item" in res && res.item) {
					const nextItem = res.item as AttentionItem;
					// Never let a late POST reply overwrite a newer closed read (e.g. delivered after attention_updated).
					setFetched((prev) => (!prev || prev.state === "open" || prev.state === "with_bot" ? nextItem : prev));
				}
				return res;
			}
		: undefined;
	const handleSettled = () => {
		queueMicrotask(() => onFocusComposer?.());
	};

	return (
		<div
			className={
				isOpenOrLost
					? "rounded-sm border border-line bg-raised px-4 py-3.5 dark:border-line-strong dark:bg-float"
					: "rounded-sm border border-line bg-soft px-4 py-3"
			}
			data-bot-chat-question={itemId}
		>
			<AttentionQuestion
				item={shownItem}
				from="chat"
				lost={Boolean(lostEntry)}
				onResolve={handleResolve}
				onForget={attention?.forget}
				onSettled={handleSettled}
				onOpenAgent={onOpenAgent}
				nodes={nodes}
			/>
		</div>
	);
}

function ConversationPane({
	bot,
	conversationId,
	cloudApi,
	summary,
	opened,
	onOpenedTaken,
	sseSupported,
	halted,
	providers,
	composer,
	draftPlace,
	takeFocus,
	agents,
	liveAgents,
	nodes,
	onOpenAgent,
	attention,
	onAttentionUpdated,
	onAttentionReconnect,
	onResolveAttention,
	onGetAttention,
	onConversationUpdated,
	onContinueInNewChat,
}: ConversationPaneProps) {
	const api = useContext(ApiContext);
	const paneRef = useRef<HTMLDivElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: once, when this conversation is shown.
	useLayoutEffect(() => {
		if (!takeFocus()) return;
		const field = paneRef.current?.querySelector<HTMLTextAreaElement>("[data-composer-textarea]");
		field?.focus();
		field?.setSelectionRange(field.value.length, field.value.length);
	}, []);
	const [detail, setDetail] = useState<CloudConversationDetail | null>(opened?.detail ?? null);
	const [entries, setEntries] = useState<CloudMessageEntry[]>([]);
	const [loaded, setLoaded] = useState(false);
	const [readError, setReadError] = useState<string | undefined>();
	const [pending, setPending] = useState<PendingMessage | undefined>(opened?.pending);
	const [streamingText, setStreamingText] = useState("");
	const [sending, setSending] = useState(false);
	const [stopping, setStopping] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const [continuing, setContinuing] = useState(false);
	const continuingRef = useRef(false);
	const [storageFullError, setStorageFullError] = useState(false);
	const hasMoreBeforeRef = useRef(false);
	const [patches, setPatches] = useState<readonly { id: number; patch: ConversationConfig }[]>([]);

	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const entriesRef = useRef(entries);
	entriesRef.current = entries;
	const detailRef = useRef(detail);
	detailRef.current = detail;
	const onUpdatedRef = useRef(onConversationUpdated);
	onUpdatedRef.current = onConversationUpdated;
	const attentionRef = useRef(attention);
	attentionRef.current = attention;
	const onResolveAttentionRef = useRef(onResolveAttention);
	onResolveAttentionRef.current = onResolveAttention;
	const apiRef = useRef(api);
	apiRef.current = api;

	// biome-ignore lint/correctness/useExhaustiveDependencies: once, when this conversation is shown.
	useEffect(() => onOpenedTaken(), []);

	useEffect(() => {
		if (detail) onUpdatedRef.current?.(toSummary(detail, bot.id));
	}, [bot.id, detail]);

	const readsRef = useRef({ started: 0, applied: 0 });
	const refresh = useCallback(async () => {
		if (!cloudApi) return;
		readsRef.current.started += 1;
		const read = readsRef.current.started;
		const isCurrent = () => mountedRef.current && read > readsRef.current.applied;
		try {
			const [conv, page] = await Promise.all([
				cloudApi.getConversation(conversationId),
				cloudApi.listMessages(conversationId, { limit: 100 }),
			]);
			if (!isCurrent()) return;
			readsRef.current.applied = read;
			const capacity = cloudStorageCapacityOf(page);
			setDetail((cur) => withNewerConfig(cur, { ...conv, ...capacity }));
			setEntries((cur) => mergeEntries(cur, page.items));
			hasMoreBeforeRef.current = Boolean(page.hasMoreBefore);
			setLoaded(true);
			setReadError(undefined);
		} catch (failure) {
			if (isCurrent()) setReadError(errorText(failure));
		}
	}, [cloudApi, conversationId]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const status = detail?.status ?? summary?.status;
	const active = isWorkingConversation({ ...(status ? { status } : {}) });
	const activeRef = useRef(active);
	activeRef.current = active;

	// The list hears of a new turn, for example when an agent reports back, before this conversation does.
	const listedStatus = summary?.status;
	const listedAt = summary?.updatedAt;
	useEffect(() => {
		const cur = detailRef.current;
		if (!cur || listedAt === undefined) return;
		if (listedAt > cur.updatedAt || (listedAt === cur.updatedAt && listedStatus !== cur.status)) void refresh();
	}, [listedAt, listedStatus, refresh]);

	// Live turn updates over SSE.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new turn opens the stream again, which may have gone to sleep.
	useEffect(() => {
		if (!cloudApi || !sseSupported) return;
		let closed = false;
		const sub = cloudApi.subscribeEvents(conversationId, {
			sseSupported: true,
			getAfterEntry: () => entriesRef.current[entriesRef.current.length - 1]?.id,
			isActiveRun: () => activeRef.current,
			onEvent: (evt) => {
				if (closed) return;
				const payload = evt.data && typeof evt.data === "object" ? (evt.data as Record<string, unknown>) : undefined;
				const nextStatus = typeof payload?.status === "string" ? (payload.status as CloudConversationDetail["status"]) : undefined;
				const applyStatus = () => {
					if (!payload || (!nextStatus && !("lastError" in payload))) return;
					const lastError = typeof payload.lastError === "string" ? payload.lastError : null;
					setDetail(
						(cur) => cur && { ...cur, ...(nextStatus ? { status: nextStatus } : {}), ...("lastError" in payload ? { lastError } : {}) },
					);
				};
				const applyEntry = () => {
					const entry = payload?.entry ? normalizeCloudMessageEntry(payload.entry) : null;
					if (entry) setEntries((cur) => mergeEntries(cur, [entry]));
				};

				switch (evt.event) {
					case "snapshot":
						if (payload) {
							setStreamingText(extractLiveStreamFromSnapshot(payload).text);
							applyStatus();
						}
						return;
					case "message_start":
						setStreamingText("");
						return;
					case "message_update":
					case "text_delta":
					case "delta": {
						if (!payload) return;
						const inner =
							payload.assistantMessageEvent && typeof payload.assistantMessageEvent === "object"
								? (payload.assistantMessageEvent as Record<string, unknown>)
								: undefined;
						const kind =
							typeof payload.kind === "string"
								? payload.kind
								: typeof inner?.type === "string"
									? inner.type
									: typeof payload.type === "string" && payload.type !== "message_update"
										? payload.type
										: evt.event;
						const delta = typeof inner?.delta === "string" ? inner.delta : typeof payload.delta === "string" ? payload.delta : "";
						if (delta && (kind === "text_delta" || kind === "delta")) setStreamingText((cur) => cur + delta);
						return;
					}
					case "entry_appended":
						applyEntry();
						return;
					case "turn_end":
					case "message_end":
					case "agent_end":
					case "agent_settled":
						setStreamingText("");
						applyEntry();
						void refresh();
						return;
					case "status":
					case "state":
					case "cloud_conv_status":
						applyStatus();
						if (nextStatus && !isWorkingConversation({ status: nextStatus })) setStreamingText("");
						if (!detailRef.current || (nextStatus && !isWorkingConversation({ status: nextStatus }))) void refresh();
						return;
				}
			},
			onResync: () => {
				if (!closed) void refresh();
			},
		});
		return () => {
			closed = true;
			sub.close();
		};
	}, [active, cloudApi, conversationId, refresh, sseSupported]);

	// Without SSE, ask while a turn runs.
	useEffect(() => {
		if (sseSupported || !active) return;
		const timer = setInterval(() => void refresh(), CLOUD_POLL_INTERVAL_MS);
		return () => clearInterval(timer);
	}, [active, refresh, sseSupported]);

	const readOnly = readOnlyReason(detail ?? summary);
	const canWrite = Boolean(cloudApi && detail) && !halted && !readOnly;

	// Changes are sent one after another, so that the last choice of the owner is also the last one the server gets.
	const patchQueueRef = useRef<Promise<boolean>>(Promise.resolve(true));
	const patchIdRef = useRef(0);
	const patchConfig = (patch: ConversationConfig) => {
		if (!cloudApi || !canWrite) return;
		patchIdRef.current += 1;
		const id = patchIdRef.current;
		setError(undefined);
		setPatches((cur) => [...cur, { id, patch }]);
		patchQueueRef.current = patchQueueRef.current.then(async () => {
			try {
				const updated = await cloudApi.patchConversation(conversationId, patch);
				if (mountedRef.current) {
					setDetail((cur) => cur && ({ ...cur, ...configOf(updated) } as CloudConversationDetail));
					// Another model has another context window.
					if (patch.model) void refresh();
				}
				return true;
			} catch (failure) {
				if (mountedRef.current) setError(errorText(failure));
				return false;
			} finally {
				if (mountedRef.current) setPatches((cur) => cur.filter((entry) => entry.id !== id));
			}
		});
	};

	const config: ConversationConfig = Object.assign(
		{
			...(detail?.provider ? { provider: detail.provider } : {}),
			...(detail?.model ? { model: detail.model } : {}),
			...(detail?.thinking ? { thinking: detail.thinking } : {}),
			...(detail?.serviceTier ? { serviceTier: detail.serviceTier } : {}),
			...(detail?.language ? { language: detail.language } : {}),
		},
		...patches.map((entry) => entry.patch),
	);
	const provider = config.provider ?? (config.model ? lookupProviderForModelId(config.model, providers) : undefined);

	const handleSubmit = async (payload: ComposerSubmitPayload) => {
		if (!cloudApi || !canWrite) throw new Error("This chat cannot take a message now.");
		// Collect open questions before sending so a question arriving while the message is in flight is not closed unseen.
		const openQuestions = (attentionRef.current?.items ?? []).filter(
			(item) => item.kind === "bot_question" && item.state === "open" && item.convId === conversationId,
		);
		setSending(true);
		try {
			if (patches.length > 0 && !(await patchQueueRef.current)) {
				throw new Error("The settings of this chat could not be changed, so your message was not sent.");
			}
			setError(undefined);
			setPending({ text: payload.message, after: entriesRef.current[entriesRef.current.length - 1]?.id ?? 0 });
			const images = toCloudImages(payload.images);
			const res = await cloudApi.sendMessage(conversationId, {
				requestId: payload.messageId || generateCloudRequestId(),
				message: payload.message,
				delivery: activeRef.current ? payload.delivery : "prompt",
				...(images.length > 0 ? { images } : {}),
			});
			// A typed message in this chat closes its open bot questions (without touching other chats).
			let resolveQuestionError: string | undefined;
			if (openQuestions.length > 0) {
				const resolveFn =
					onResolveAttentionRef.current ??
					(apiRef.current ? (id: string, req: AttentionResolveRequest) => apiRef.current!.resolveAttention(id, req) : undefined);
				if (resolveFn) {
					const outcomes = await Promise.allSettled(openQuestions.map((q) => resolveFn(q.itemId, { action: "resolve" })));
					const rejected = outcomes.find((entry): entry is PromiseRejectedResult => {
						if (entry.status !== "rejected") return false;
						const code = apiErrorCode(entry.reason);
						if (code === "already_answered" || code === "already_resolved" || code === "not_found") return false;
						if (entry.reason instanceof ApiError && entry.reason.status === 404) return false;
						return true;
					});
					if (rejected) resolveQuestionError = errorText(rejected.reason);
				}
			}
			if (!mountedRef.current) return;
			setStorageFullError(false);
			if (resolveQuestionError) setError(resolveQuestionError);
			const next = res.status;
			if (next) setDetail((cur) => cur && { ...cur, status: next });
			await refresh();
		} catch (failure) {
			if (mountedRef.current) {
				setPending(undefined);
				setError(errorText(failure));
				if (isCloudStorageFullError(failure)) setStorageFullError(true);
			}
			throw failure;
		} finally {
			if (mountedRef.current) setSending(false);
		}
	};

	const handleAbort = async () => {
		if (!cloudApi || stopping) return;
		setStopping(true);
		setError(undefined);
		try {
			const res = await cloudApi.sendCommand(conversationId, { type: "abort" });
			if (!mountedRef.current) return;
			setDetail((cur) => cur && { ...cur, status: res.status ?? "interrupted" });
			setStreamingText("");
			await refresh();
		} catch (failure) {
			if (mountedRef.current) setError(errorText(failure));
		} finally {
			if (mountedRef.current) setStopping(false);
		}
	};
	const stopMeta = useMemo<AgentMutationMeta | undefined>(
		() =>
			stopping
				? { pendingLanes: new Set(), stoppingTasks: new Map(), inFlightRequestIds: new Set(), abortingSince: Date.now() }
				: undefined,
		[stopping],
	);

	const pendingArrived =
		pending !== undefined &&
		entries.some((entry) => {
			const text = ownerTextOf(entry);
			return text !== undefined && (pending.after !== undefined ? entry.id > pending.after : text === pending.text);
		});
	const pendingText = pending && !pendingArrived && (sending || active || !loaded) ? pending.text : undefined;

	const storageBytes = detail?.storageBytes;
	const storageLimitBytes = detail?.storageLimitBytes;
	const hasCapacity = storageBytes !== undefined && storageLimitBytes !== undefined && storageLimitBytes > 0;
	const storageRatio = hasCapacity ? storageBytes / storageLimitBytes : 0;
	const storageFull = storageFullError || (hasCapacity && storageBytes >= storageLimitBytes);
	const persistentBotChat = (detail?.ownerKind ?? "bot_persistent") === "bot_persistent" && Boolean(detail?.botId ?? bot.id);
	const showStorageNotice = Boolean(detail) && persistentBotChat && !readOnly && (storageFull || storageRatio >= CLOUD_STORAGE_WARNING_RATIO);
	const handleContinueInNewChat = async () => {
		if (!cloudApi || !detail || continuingRef.current) return;
		continuingRef.current = true;
		setContinuing(true);
		setError(undefined);
		try {
			const allEntries = await lookBackForCloudSummary(
				entriesRef.current,
				hasMoreBeforeRef.current,
				(beforeEntry) => cloudApi.listMessages(conversationId, { beforeEntry, limit: 100 }),
				mergeEntries,
			);
			const carryOver = buildCloudCarryOver(detail.name, allEntries);
			await onContinueInNewChat(detail, carryOver);
		} catch (failure) {
			if (mountedRef.current) setError(errorText(failure));
		} finally {
			continuingRef.current = false;
			if (mountedRef.current) setContinuing(false);
		}
	};

	const focusComposer = useCallback(() => {
		paneRef.current?.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")?.focus();
	}, []);

	return (
		<div ref={paneRef} className="@container flex min-h-0 min-w-0 flex-1 flex-col" data-bot-chat-active={conversationId}>
			<BotTranscript
				conversationId={conversationId}
				botName={bot.name}
				entries={entries}
				loaded={loaded}
				loading={!loaded && !readError}
				pendingText={pendingText}
				streamingText={streamingText}
				active={active}
				lastError={detail?.lastError}
				{...(liveAgents ? { liveAgents } : {})}
				{...(onOpenAgent ? { onOpenAgent } : {})}
				renderQuestion={(itemId, fallbackText) => (
					<ChatQuestionCard
						key={itemId}
						itemId={itemId}
						fallbackText={fallbackText}
						attention={attention}
						nodes={nodes}
						onAttentionUpdated={onAttentionUpdated}
						onAttentionReconnect={onAttentionReconnect}
						onResolveAttention={onResolveAttention}
						onGetAttention={onGetAttention}
						onOpenAgent={onOpenAgent}
						onFocusComposer={focusComposer}
					/>
				)}
			>
				{readError && (
					<div role="alert" className="flex flex-wrap items-center gap-2 text-meta text-red" data-bot-chat-read-error="">
						<span className="min-w-0 break-words">This chat could not be loaded. {readError}</span>
						<Button type="button" variant="secondary" size="xs" onClick={() => void refresh()}>
							Try again
						</Button>
					</div>
				)}
			</BotTranscript>

			<div className="shrink-0 px-5 pb-4 pt-2" data-bot-composer-dock="">
				<div className="mx-auto w-full max-w-chat">
					{showStorageNotice && (
						<div className="mb-2" data-bot-storage-notice={storageFull ? "full" : "warning"}>
							<CloudStorageNotice
								ratio={storageRatio}
								full={storageFull}
								action={
									<Button
										type="button"
										size="sm"
										variant="outline"
										disabled={continuing || sending}
										onClick={() => void handleContinueInNewChat()}
										data-bot-continue-new-chat=""
									>
										{continuing ? "Continuing…" : "Continue in a new chat"}
									</Button>
								}
							/>
						</div>
					)}
					<WaitingForAgents agents={agentsOfConversation(agents, conversationId)} onOpenAgent={onOpenAgent} />
					{readOnly ? (
						<>
							{error && (
								<p role="alert" className="mb-2 text-meta text-red">
									{error}
								</p>
							)}
							<div
								className="flex min-h-11 items-center justify-between gap-3 rounded-md bg-soft px-3 py-2 text-ui text-muted"
								role="note"
								data-bot-chat-readonly=""
							>
								<span className="min-w-0">{readOnly}</span>
								{active && cloudApi && (
									<Button
										type="button"
										variant="secondary"
										size="sm"
										disabled={stopping}
										onClick={() => void handleAbort()}
										data-bot-chat-stop=""
									>
										<Square {...uiIcon(14)} />
										<span>{stopping ? "Stopping…" : "Stop"}</span>
									</Button>
								)}
							</div>
						</>
					) : (
						<ComposerDock
							{...composer}
							draftPlace={draftPlace}
							provider={provider}
							modelId={config.model}
							switchingModel={patches.some((entry) => entry.patch.model !== undefined)}
							onSelectModel={(nextProvider, nextModel, nextTier, nextThinking) =>
								patchConfig({
									provider: nextProvider,
									model: nextModel,
									...(nextTier ? { serviceTier: nextTier } : {}),
									...(nextThinking ? { thinking: nextThinking } : {}),
								})
							}
							thinking={config.thinking}
							onThinkingChange={(next) => patchConfig({ thinking: next })}
							serviceTier={config.serviceTier}
							onChangeServiceTier={(next) => patchConfig({ serviceTier: next })}
							responseLanguage={config.language ?? undefined}
							onChangeResponseLanguage={(next) => patchConfig({ language: next ?? null })}
							contextUsage={detail?.contextUsage}
							telemetry={cloudUsageTelemetry(detail?.usage)}
							mutationMeta={stopMeta}
							running={active}
							sending={sending}
							disabled={!canWrite}
							draftWhileDisabled
							error={error}
							onDismissError={() => setError(undefined)}
							onAbort={() => void handleAbort()}
							onSubmit={handleSubmit}
						/>
					)}
				</div>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// The tab: a draft or one conversation
// ---------------------------------------------------------------------------

export function BotChatTab({
	bot,
	cloudClient,
	conversations = NO_CONVERSATIONS,
	selectedConversationId,
	onSelectConversation,
	onConversationCreated,
	onConversationUpdated,
	agents = NO_AGENTS,
	liveAgents,
	nodes,
	onOpenAgent,
	attention,
	onAttentionUpdated,
	onAttentionReconnect,
	onResolveAttention,
	onGetAttention,
	homeConversationId,
	draftIntent = "new",
	projects,
	grantedProjectIds,
	sseSupported = false,
	hostNode,
	providers = NO_PROVIDERS,
	clientRole,
	availableCommands,
	onConnectProvider,
	onSpawnChat,
}: BotChatTabProps) {
	const api = useContext(ApiContext);
	const cloudApi = useMemo(() => cloudClient ?? (api ? new CloudApiClient(api) : null), [api, cloudClient]);
	const projectSelectId = useId();

	const [prefs, setPrefs] = useState(() => loadModelPreferences());
	const [picked, setPicked] = useState<{ provider?: string; modelId?: string } | undefined>();
	// Until the owner picks a model the choice follows the Bot and the model list, which arrives later.
	const draftModel = picked ?? resolveBotChatModelSelection(bot.defaultModel, providers, prefs.lastModel);
	const draftProvider = draftModel.provider ?? (draftModel.modelId ? lookupProviderForModelId(draftModel.modelId, providers) : undefined);
	const [thinking, setThinking] = useState<AgentThinkingLevel | undefined>(() =>
		isThinkingLevel(bot.defaultThinking) ? bot.defaultThinking : isThinkingLevel(prefs.lastThinking) ? prefs.lastThinking : "medium",
	);
	const [serviceTier, setServiceTier] = useState<ServiceTier | undefined>(() => prefs.lastServiceTier);
	const [responseLanguage, setResponseLanguage] = useDraftLanguage();
	const [selectedProjectId, setSelectedProjectId] = useState("");
	const [sending, setSending] = useState(false);
	const [draftPending, setDraftPending] = useState<string | undefined>();
	const [draftError, setDraftError] = useState<string | undefined>();
	const [opened, setOpened] = useState<OpenedConversation | undefined>();

	const [ownConvId, setOwnConvId] = useState<string | undefined>();
	const [continuingHome, setContinuingHome] = useState(false);
	const continuingHomeRef = useRef(false);
	const activeConvId = onSelectConversation ? selectedConversationId : (selectedConversationId ?? ownConvId);
	const activeConvIdRef = useRef(activeConvId);
	activeConvIdRef.current = activeConvId;
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	/** A chat that was created, but whose first message did not go out. Sending again uses it. */
	const unsentRef = useRef<{ settings: string; conv: CloudConversationSummary } | undefined>(undefined);

	const effectiveProjectIds = useMemo(() => grantedProjectIds ?? bot.projectIds ?? [], [bot.projectIds, grantedProjectIds]);
	const projectItems = useMemo(
		() => [
			{ value: "", label: "No project scope" },
			...effectiveProjectIds.map((id) => ({ value: id, label: resolveProjectName(projects, id) })),
		],
		[effectiveProjectIds, projects],
	);

	const halted = isBotPaused(bot);
	const botName = sanitize(bot.name);
	const draftNodeId = hostNode?.info.id ?? CLOUD_NODE_ID;
	const homeId = homeConversationId ?? resolveHomeConversation(bot.id, conversations)?.id;
	const isHome = activeConvId ? activeConvId === homeId : draftIntent === "home";
	const draftPlace: DraftPlace = {
		node: draftNodeId,
		conversation: draftConversation(bot.id, isHome ? "home" : activeConvId ? { id: activeConvId } : "new"),
	};
	useHomeDraftTakeover(draftNodeId, bot.id, isHome ? homeId : undefined, continuingHome, continuingHomeRef);

	// A draft that becomes a conversation gets another composer. Its ref ends before the draft leaves the page.
	const wroteInDraftRef = useRef(false);
	const draftRef = useCallback((draft: HTMLDivElement | null) => {
		if (!draft) return;
		return () => {
			wroteInDraftRef.current = draft.querySelector("[data-composer-textarea]") === document.activeElement;
		};
	}, []);
	const takeFocus = useCallback(() => {
		const wrote = wroteInDraftRef.current;
		wroteInDraftRef.current = false;
		return wrote;
	}, []);

	const sendDraft = async (payload: ComposerSubmitPayload, settings: Omit<BotChatSpawnInput, "message">) => {
		if (!cloudApi) {
			if (!onSpawnChat) throw new Error("Cloud conversation client is not available.");
			await onSpawnChat({
				message: payload.message,
				...(payload.images.length > 0 ? { images: payload.images } : {}),
				...(payload.messageId ? { messageId: payload.messageId } : {}),
				...settings,
			});
			return;
		}
		const body: CreateCloudConversationRequest = { ownerKind: "bot_persistent", botId: bot.id, ...settings };
		const settingsKey = JSON.stringify(body);
		const unsent = unsentRef.current?.settings === settingsKey ? unsentRef.current.conv : undefined;
		unsentRef.current = undefined;
		const toHome = draftIntent === "home" && !settings.projectId;
		const { conv, created } = toHome
			? await openHomeConversation(cloudApi, bot.id, body)
			: { conv: unsent ?? (await cloudApi.createConversation(body)), created: true };
		const images = toCloudImages(payload.images);
		let status: CloudConversationDetail["status"];
		try {
			const res = await cloudApi.sendMessage(conv.id, {
				requestId: payload.messageId || generateCloudRequestId(),
				message: payload.message,
				delivery: isWorkingConversation(conv) ? payload.delivery : "prompt",
				...(images.length > 0 ? { images } : {}),
			});
			status = res.status ?? "running";
		} catch (failure) {
			if (!toHome && !isCloudConversationDeletedError(failure)) unsentRef.current = { settings: settingsKey, conv };
			throw failure;
		}
		const detail: CloudConversationDetail = { ...conv, status };
		if (created) onConversationCreated?.(detail);
		else onConversationUpdated?.(toSummary(detail, bot.id));
		if (!mountedRef.current) return;
		setSelectedProjectId("");
		// The owner may have opened another chat in the meantime. Leave them there.
		if (activeConvIdRef.current !== undefined) return;
		setOpened({ detail, pending: { text: payload.message, ...(created ? { after: 0 } : {}) } });
		setOwnConvId(conv.id);
		onSelectConversation?.(conv.id);
	};

	const handleSubmitDraft = async (payload: ComposerSubmitPayload) => {
		setSending(true);
		setDraftError(undefined);
		setDraftPending(payload.message);
		try {
			await sendDraft(payload, {
				...(selectedProjectId ? { projectId: selectedProjectId } : {}),
				...(draftProvider && draftModel.modelId ? { provider: draftProvider } : {}),
				...(draftModel.modelId ? { model: draftModel.modelId } : {}),
				...(thinking ? { thinking } : {}),
				...(serviceTier ? { serviceTier } : {}),
				...(responseLanguage ? { language: responseLanguage } : {}),
			});
		} catch (failure) {
			if (mountedRef.current) setDraftError(errorText(failure));
			throw failure;
		} finally {
			if (mountedRef.current) {
				setSending(false);
				setDraftPending(undefined);
			}
		}
	};

	const messageDrafts = useMessageDrafts();
	const continueInNewChat = useCallback(
		async (source: CloudConversationDetail, carryOver: string): Promise<void> => {
			if (!cloudApi) throw new Error("Cloud conversation client is not available.");
			continuingHomeRef.current = true;
			setContinuingHome(true);
			try {
				const config: CreateCloudConversationRequest = {
					ownerKind: "bot_persistent",
					botId: bot.id,
					continueFrom: source.id,
					...(source.projectId ? { projectId: source.projectId } : {}),
					...(source.provider ? { provider: source.provider } : {}),
					...(source.model ? { model: source.model } : {}),
					...(source.thinking ? { thinking: source.thinking } : {}),
					...(source.serviceTier ? { serviceTier: source.serviceTier } : {}),
					...(source.language ? { language: source.language } : {}),
					...(source.tools ? { tools: source.tools } : {}),
				};
				const created = await cloudApi.createConversation(config);
				if (messageDrafts) {
					const oldPlace = draftPlace;
					const oldDraft = messageDrafts.field(oldPlace).read();
					const oldIdPlace: DraftPlace = {
						node: draftNodeId,
						conversation: draftConversation(bot.id, { id: source.id }),
					};
					if (oldPlace.conversation !== oldIdPlace.conversation && messageDrafts.has(oldPlace)) {
						await messageDrafts.takeOver(oldPlace, oldIdPlace);
					}
					const newIdPlace: DraftPlace = {
						node: draftNodeId,
						conversation: draftConversation(bot.id, { id: created.id }),
					};
					const homePlace: DraftPlace = { node: draftNodeId, conversation: draftConversation(bot.id, "home") };
					const createdIsHome =
						created.id === homeId || created.logicalKey === homeLogicalKey(bot.id);
					await messageDrafts.ready(newIdPlace);
					if (createdIsHome) await messageDrafts.ready(homePlace);
					if (!messageDrafts.has(newIdPlace) && !(createdIsHome && messageDrafts.has(homePlace))) {
						const text = [carryOver, oldDraft.text].filter((part) => part.trim()).join("\n\n");
						if (text || oldDraft.images.length > 0) {
							messageDrafts.field(createdIsHome ? homePlace : newIdPlace).write(text, oldDraft.images);
						}
					}
				}
				onConversationCreated?.(created);
				if (source.logicalKey && created.logicalKey === source.logicalKey) {
					onConversationUpdated?.({ ...toSummary(source, bot.id), logicalKey: null });
				}
				setOpened({ detail: created });
				setOwnConvId(created.id);
				onSelectConversation?.(created.id);
			} finally {
				continuingHomeRef.current = false;
				setContinuingHome(false);
			}
		},
		[
			bot.id,
			cloudApi,
			draftNodeId,
			draftPlace,
			homeId,
			messageDrafts,
			onConversationCreated,
			onConversationUpdated,
			onSelectConversation,
		],
	);

	const composer: SharedComposerProps = {
		nodeId: draftNodeId,
		providers: providers as HarnessModelProvider[],
		canManageProviders: clientRole === "admin",
		...(onConnectProvider ? { onConnectProvider } : {}),
		...(availableCommands ? { availableCommands } : {}),
		slashCommandKind: "agent",
		placeholder: halted ? `${botName} is ${bot.paused ? "paused" : "turned off"}` : `Message ${botName}…`,
		modelPreferences: prefs,
		onModelPreferencesChange: setPrefs,
	};

	if (activeConvId) {
		return (
			<div className="flex min-h-0 min-w-0 flex-1 flex-col" data-bot-chat-tab="">
				<ConversationPane
					key={activeConvId}
					bot={bot}
					conversationId={activeConvId}
					cloudApi={cloudApi}
					summary={conversations.find((conv) => conv.id === activeConvId)}
					opened={opened?.detail.id === activeConvId ? opened : undefined}
					onOpenedTaken={() => setOpened(undefined)}
					sseSupported={sseSupported}
					halted={halted}
					providers={providers}
					composer={composer}
					draftPlace={draftPlace}
					takeFocus={takeFocus}
					agents={agents}
					liveAgents={liveAgents}
					nodes={nodes}
					onOpenAgent={onOpenAgent}
					attention={attention}
					onAttentionUpdated={onAttentionUpdated}
					onAttentionReconnect={onAttentionReconnect}
					onResolveAttention={onResolveAttention}
					onGetAttention={onGetAttention}
					onConversationUpdated={onConversationUpdated}
					onContinueInNewChat={continueInNewChat}
				/>
			</div>
		);
	}

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col" data-bot-chat-tab="">
			<div
				ref={draftRef}
				className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-y-auto scroll-stable px-5 py-8"
				data-bot-chat-draft={draftIntent}
			>
				<div className="mx-auto flex w-full max-w-chat flex-col gap-5">
					{draftPending ? (
						<PendingOwnerMessage text={draftPending} />
					) : (
						<p className="mx-auto max-w-[520px] text-center text-talk text-muted" data-bot-chat-purpose="">
							{sanitize(bot.description?.trim() || `Write to ${bot.name} to start.`)}
						</p>
					)}

					{effectiveProjectIds.length > 0 && (
						<div className="flex items-center justify-center gap-2">
							<label htmlFor={projectSelectId} className="text-meta text-subtle">
								Project scope
							</label>
							<Select items={projectItems} value={selectedProjectId} onValueChange={(next) => setSelectedProjectId(next ?? "")}>
								<SelectTrigger id={projectSelectId} size="sm" className="w-[220px] text-ui" disabled={sending} data-bot-chat-project="">
									<SelectValue className="data-placeholder:text-ink" />
								</SelectTrigger>
								<SelectContent>
									{projectItems.map((item) => (
										<SelectItem key={item.value || "__none__"} value={item.value}>
											{item.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					)}

					<ComposerDock
						{...composer}
						draftPlace={draftPlace}
						provider={draftProvider}
						modelId={draftModel.modelId}
						onSelectModel={(nextProvider, nextModelId, nextTier, nextThinking) => {
							setPicked({ provider: nextProvider, modelId: nextModelId });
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
						}}
						thinking={thinking}
						onThinkingChange={(next) => {
							setThinking(next);
							setPrefs((cur) => saveLastSelection({ thinking: next }, cur));
						}}
						serviceTier={serviceTier}
						onChangeServiceTier={(next) => {
							setServiceTier(next);
							setPrefs((cur) => saveLastSelection({ serviceTier: next }, cur));
						}}
						responseLanguage={responseLanguage}
						onChangeResponseLanguage={setResponseLanguage}
						sending={sending}
						disabled={halted}
						draftWhileDisabled
						error={draftError}
						onDismissError={() => setDraftError(undefined)}
						onSubmit={handleSubmitDraft}
						autoFocus
					/>
				</div>
			</div>
		</div>
	);
}
