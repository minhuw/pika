import type { AgentThinkingLevel, ServiceTier } from "@pika/protocol";
import { type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, apiErrorCode, useApi } from "../lib/api";
import {
	CLOUD_NODE_ID,
	CloudApiClient,
	type CloudCommandRequest,
	type CloudConversationDetail,
	type CloudConversationStatus,
	type CloudConversationSummary,
	type CloudConversationsPage,
	type CloudConversationTools,
	type CloudDataAccessMode,
	type CloudDeliveryMode,
	type CloudEventSubscription,
	type CloudExportResult,
	type CloudImageAttachment,
	type CloudMessageEntry,
	type CloudModelsResponse,
	type CloudSseEvent,
	type CloudTransportMode,
	type CloudVerifiedExportReceipt,
	cloudStorageCapacityOf,
	computeCloudExportSha256,
	extractLiveStreamFromSnapshot,
	extractLiveToolsFromSnapshot,
	generateCloudRequestId,
	generateIdempotencyKey,
	isCloudConversationDeletedError,
	isCloudIdempotencyConflict,
	isCloudStorageFullError,
	isOwnersCloudConversation,
	isUncertainCloudError,
	matchesVerifiedCloudExport,
	normalizeCloudMessageEntry,
	toWellFormedString,
	triggerCloudExportDownload,
	verifyCloudExportResult,
} from "../lib/cloud";
import { canSealCloudConversations, invalidateHealthOnDegradedStatus, isCloudDrainMode } from "../lib/relay";
import type { CloudCapability, CloudMode } from "../lib/types";
import type { NodesClient, NodesSnapshot } from "../nodes/client";
import type { MagpieQuotaReport } from "../nodes/contract";
import { useMessageDrafts } from "../nodes/message-drafts";
import { buildCloudCarryOver, hasCloudSummary } from "./carryOver";
import { estimateCloudMessageWireBytes } from "./imageDownscaler";

export const CLOUD_CONVERSATIONS_KEY = ["cloud", "conversations"] as const;
export const CLOUD_MODELS_KEY = ["cloud", "models"] as const;
export const CLOUD_QUOTA_KEY = ["cloud", "quota"] as const;

const CLOUD_MESSAGES_PAGE_LIMIT = 100;
const MAX_CLOUD_CATCHUP_PAGES = 50;
const INITIAL_HYDRATE_MAX_RETRIES = 4;
/** How far back "Continue in a new conversation" looks for the last summary. What follows one is at most 4 MiB of context. */
const MAX_SUMMARY_LOOKBACK_PAGES = 10;

type HydrateInitialOutcome =
	| { status: "ok" }
	| { status: "cancelled" }
	| { status: "deleted" }
	| { status: "error"; retryable: boolean; cause: unknown };

function isRetryableInitialLoadError(cause: unknown): boolean {
	if (isCloudConversationDeletedError(cause)) return false;
	if (!(cause instanceof ApiError)) return true;
	return cause.status === 0 || cause.status === 408 || cause.status === 429 || cause.status >= 500;
}

function initialLoadRetryDelayMs(cause: unknown, attempt: number): number {
	if (cause instanceof ApiError && typeof cause.retryAfter === "number" && Number.isFinite(cause.retryAfter)) {
		return Math.max(0, Math.min(30_000, Math.round(cause.retryAfter * 1_000)));
	}
	const backoff = [200, 500, 1_000, 2_000];
	return backoff[Math.min(attempt, backoff.length - 1)]!;
}

export interface CloudStreamingTool {
	id: string;
	name: string;
	status: "running" | "done" | "error";
	detail?: string;
}

export interface CloudStreamingState {
	text: string;
	thinking: string;
	activeTools: readonly CloudStreamingTool[];
}

export const EMPTY_CLOUD_STREAMING: CloudStreamingState = {
	text: "",
	thinking: "",
	activeTools: [],
};

export interface CloudCreateAndSendInput {
	message: string;
	images?: CloudImageAttachment[];
	/** Outbox entry id, kept across reloads and retries (`design.md` §A). */
	requestId?: string;
	provider?: string;
	model?: string;
	thinking?: AgentThinkingLevel;
	serviceTier?: ServiceTier;
	language?: string;
	projectId?: string | null;
	tools?: Partial<CloudConversationTools>;
	contextWindow?: number;
	maxTokens?: number;
	api?: string;
}

/** Facts of the model that only the catalog knows. */
export type CloudContinueInput = Pick<CloudCreateAndSendInput, "serviceTier" | "contextWindow" | "maxTokens" | "api">;

export interface CloudContinuation {
	conversation: CloudConversationDetail;
	/** The old conversation in short, for the first message. */
	carryOver: string;
}

export interface CloudSendInput {
	message: string;
	images?: CloudImageAttachment[];
	delivery?: CloudDeliveryMode;
	/** Outbox entry id, kept across reloads and retries (`design.md` §A). */
	requestId?: string;
}

export interface CloudExportNotice {
	conversationId: string;
	count: number | null;
	sealedEntryId: number | null;
	sha256: string | null;
	incomplete: boolean;
	verified: boolean;
	verificationError?: string | null;
}

export interface CloudActionOptions {
	/** Explicitly allows actions originating from a left-sidebar row menu for a non-selected conversation. */
	allowNonSelected?: boolean;
}

interface PendingCloudSubmission {
	targetConversationId?: string;
	createdConversationId?: string;
	createdConversation?: CloudConversationDetail;
	idempotencyKey?: string;
	createConfigKey?: string;
	requestId: string;
	normalizedText: string;
	delivery: CloudDeliveryMode;
	imageDigest: string;
}

export function cloudConversationTitle(conv: Pick<CloudConversationSummary, "name" | "id">): string {
	const name = conv.name?.trim();
	return name ? name : "Untitled conversation";
}

/** True ONLY while a Cloud turn/generation is actively executing (`status === "running"`). */
export function isActiveCloudStatus(status: CloudConversationStatus | undefined): boolean {
	return status === "running";
}

/** True when a Cloud conversation can be resumed via the `continue` command (including `queued` with no active run). */
export function canContinueCloudStatus(status: CloudConversationStatus | undefined): boolean {
	return status === "paused" || status === "interrupted" || status === "error" || status === "queued";
}

async function computeCloudImageDigest(images?: readonly CloudImageAttachment[]): Promise<string> {
	if (!images || images.length === 0) return "";
	const raw = images.map((img) => `${img.mimeType}:${img.data}`).join("\n");
	try {
		return await computeCloudExportSha256(raw);
	} catch {
		return raw;
	}
}

function computeCreateConfigKey(input: Omit<CloudCreateAndSendInput, "message">): string {
	return JSON.stringify({
		provider: input.provider ?? "",
		model: input.model ?? "",
		thinking: input.thinking ?? "",
		serviceTier: input.serviceTier ?? "",
		language: input.language ?? "",
		projectId: input.projectId ?? "",
		contextWindow: input.contextWindow ?? null,
		maxTokens: input.maxTokens ?? null,
		api: input.api ?? "",
		tools: {
			memory: input.tools?.memory ?? true,
			web: input.tools?.web ?? false,
			mcp: input.tools?.mcp ?? false,
		},
	});
}

function errorWithCode(message: string, code: string): Error {
	return Object.assign(new Error(message), { body: { code } });
}

function errorMessage(error: unknown): string {
	if (error && typeof error === "object" && "body" in error) {
		const body = (error as { body?: unknown }).body;
		if (body && typeof body === "object" && typeof (body as { message?: unknown }).message === "string") {
			const msg = (body as { message: string }).message.trim();
			if (msg) return msg;
		}
	}
	return error instanceof Error ? error.message : String(error);
}

export function mergeCloudMessages(existing: readonly CloudMessageEntry[], incoming: readonly CloudMessageEntry[]): CloudMessageEntry[] {
	if (incoming.length === 0) return existing as CloudMessageEntry[];
	const map = new Map<string, CloudMessageEntry>();
	for (const item of existing) {
		const key = Number.isFinite(item.id) ? `id:${item.id}` : `entry:${item.entryId ?? JSON.stringify(item)}`;
		map.set(key, item);
	}
	for (const item of incoming) {
		const key = Number.isFinite(item.id) ? `id:${item.id}` : `entry:${item.entryId ?? JSON.stringify(item)}`;
		map.set(key, item);
	}
	return [...map.values()].sort((a, b) => a.id - b.id);
}

function highestEntryId(messages: readonly CloudMessageEntry[]): number | undefined {
	let max: number | undefined;
	for (const msg of messages) {
		if (Number.isSafeInteger(msg.id) && (max === undefined || msg.id > max)) max = msg.id;
	}
	return max;
}

function sortCloudConversations(items: readonly CloudConversationSummary[]): CloudConversationSummary[] {
	return [...items].sort((a, b) => {
		if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
		return (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0) || b.id.localeCompare(a.id);
	});
}

function normalizeSseMessageEntry(raw: unknown): CloudMessageEntry | null {
	return normalizeCloudMessageEntry(raw);
}

export interface UseCloudConversationsOptions {
	enabled: boolean;
	capabilities: ReadonlySet<CloudCapability>;
	cloudMode?: CloudMode | undefined;
	client: NodesClient | null;
	socketStatus: NodesSnapshot["status"];
	routeConversationId?: string | undefined;
	onNavigateCloud?: (conversationId?: string) => void;
}

export interface CloudConversationsController {
	enabled: boolean;
	capabilities: ReadonlySet<CloudCapability>;
	cloudMode: CloudMode | undefined;
	drainMode: boolean;
	pauseExec: boolean;
	acceptNew: boolean;
	canSeal: boolean;
	conversations: readonly CloudConversationSummary[];
	showArchived: boolean;
	setShowArchived: (archived: boolean) => void;
	hasMoreConversations: boolean;
	loadingMoreConversations: boolean;
	loadMoreConversations: () => Promise<void>;
	loadingList: boolean;
	listError: unknown;
	models: CloudModelsResponse | undefined;
	loadingModels: boolean;
	modelsError?: string | null;
	modelsErrorCode?: string | undefined;
	fetchQuota?: (signal?: AbortSignal) => Promise<MagpieQuotaReport | undefined>;
	selectedId: string | undefined;
	draftMode: boolean;
	activeSummary: CloudConversationSummary | undefined;
	activeDetail: CloudConversationDetail | undefined;
	messages: readonly CloudMessageEntry[];
	hasMoreBefore: boolean;
	loadingDetail: boolean;
	loadingMore: boolean;
	streaming: CloudStreamingState;
	transportMode: CloudTransportMode;
	sending: boolean;
	compacting: boolean;
	repairing: boolean;
	sealing: boolean;
	exporting: boolean;
	actionError: string | null;
	actionErrorCode: string | undefined;
	/** The server refused something for the selected conversation because its storage is full. */
	storageFull?: boolean;
	exportNotice: CloudExportNotice | null;
	verifiedExports: Readonly<Record<string, CloudVerifiedExportReceipt>>;
	pendingInboxBytes: number;
	hasVerifiedExport: (
		conv: Pick<CloudConversationSummary, "id" | "lifecycleState" | "sealedEntryId" | "sealedSha256"> | undefined,
	) => boolean;
	selectConversation: (id: string) => void;
	startNewDraft: () => void;
	createAndSend: (input: CloudCreateAndSendInput) => Promise<CloudConversationDetail>;
	sendMessage: (input: CloudSendInput) => Promise<void>;
	/** Makes an empty conversation with the settings and the privacy lock of this one. Opens and sends nothing. */
	continueInNewConversation?: (id: string, input: CloudContinueInput) => Promise<CloudContinuation>;
	patchConversation: (
		id: string,
		patch: Parameters<CloudApiClient["patchConversation"]>[1],
		options?: CloudActionOptions,
	) => Promise<CloudConversationDetail>;
	sendCommand: (id: string, command: CloudCommandRequest, options?: CloudActionOptions) => Promise<void>;
	repairArchive: (id: string, options?: CloudActionOptions) => Promise<void>;
	sealConversation: (id: string, options?: CloudActionOptions) => Promise<void>;
	exportConversation: (id: string, options?: CloudActionOptions) => Promise<CloudExportResult>;
	deleteConversation: (
		conv: Pick<CloudConversationSummary, "id" | "lifecycleState" | "sealedEntryId" | "sealedSha256">,
		options?: CloudActionOptions,
	) => Promise<void>;
	loadEarlierMessages: () => Promise<void>;
	retryLoadActive: () => void;
	refreshList: () => Promise<void>;
	refreshModels: () => Promise<void>;
	clearError: () => void;
	clearExportNotice: () => void;
}

export function useCloudConversations(options: UseCloudConversationsOptions): CloudConversationsController {
	const { enabled, capabilities, cloudMode, client, socketStatus, routeConversationId, onNavigateCloud } = options;
	const api = useApi();
	const queryClient = useQueryClient();

	const cloudApi = useMemo(
		() =>
			new CloudApiClient(api, {
				onDegradedStatus: (err) => {
					invalidateHealthOnDegradedStatus(queryClient, err);
				},
			}),
		[api, queryClient],
	);

	const drainMode = isCloudDrainMode(cloudMode, capabilities);
	const pauseExec = cloudMode ? cloudMode.pauseExec : false;
	const acceptNew = cloudMode ? cloudMode.acceptNew : !drainMode;
	const canSeal = canSealCloudConversations(cloudMode, capabilities);
	const sseSupported = capabilities.has("sse");

	const [showArchived, setShowArchived] = useState(false);
	const showArchivedRef = useRef(showArchived);
	showArchivedRef.current = showArchived;

	const listQueryKey = useMemo(() => [...CLOUD_CONVERSATIONS_KEY, showArchived ? "archived" : "active"] as const, [showArchived]);

	const listQuery = useInfiniteQuery({
		queryKey: listQueryKey,
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) =>
			cloudApi.listConversations({
				order: "updated",
				limit: 100,
				archived: showArchived,
				includeSealed: true,
				...(pageParam ? { cursor: pageParam } : {}),
			}),
		getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
		enabled,
		staleTime: 15_000,
	});

	const modelsQuery = useQuery({
		queryKey: CLOUD_MODELS_KEY,
		queryFn: () => cloudApi.listModels(),
		enabled,
		staleTime: 60_000,
		retry: false,
	});

	const conversations = useMemo(() => {
		const byId = new Map<string, CloudConversationSummary>();
		for (const page of listQuery.data?.pages ?? []) {
			for (const item of page.items) {
				if (item.lifecycleState === "deleting") continue;
				if (item.archived !== showArchived) continue;
				byId.set(item.id, item);
			}
		}
		return sortCloudConversations([...byId.values()]);
	}, [listQuery.data?.pages, showArchived]);
	const conversationsRef = useRef<readonly CloudConversationSummary[]>(conversations);
	conversationsRef.current = conversations;

	const [selectedId, setSelectedId] = useState<string | undefined>(routeConversationId);
	const [draftMode, setDraftMode] = useState<boolean>(() => !routeConversationId);
	const [loadRetryNonce, setLoadRetryNonce] = useState(0);
	const [activeDetail, setActiveDetail] = useState<CloudConversationDetail | undefined>(undefined);
	const [messages, setMessages] = useState<CloudMessageEntry[]>([]);
	const [hasMoreBefore, setHasMoreBefore] = useState(false);
	const [loadingDetail, setLoadingDetail] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [streaming, setStreaming] = useState<CloudStreamingState>(EMPTY_CLOUD_STREAMING);
	const [transportMode, setTransportMode] = useState<CloudTransportMode>("closed");
	const [sending, setSending] = useState(false);
	const [compacting, setCompacting] = useState(false);
	const [repairing, setRepairing] = useState(false);
	const [sealing, setSealing] = useState(false);
	const [exporting, setExporting] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [actionErrorCode, setActionErrorCode] = useState<string | undefined>(undefined);
	const [storageFullIds, setStorageFullIds] = useState<ReadonlySet<string>>(new Set());
	const [exportNotice, setExportNotice] = useState<CloudExportNotice | null>(null);
	const [verifiedExports, setVerifiedExports] = useState<Readonly<Record<string, CloudVerifiedExportReceipt>>>({});
	const [pendingInboxBytes, setPendingInboxBytes] = useState(0);

	const subscriptionRef = useRef<CloudEventSubscription | null>(null);
	const messagesRef = useRef<CloudMessageEntry[]>(messages);
	messagesRef.current = messages;
	const detailRef = useRef<CloudConversationDetail | undefined>(activeDetail);
	detailRef.current = activeDetail;
	const selectedIdRef = useRef<string | undefined>(selectedId);
	selectedIdRef.current = selectedId;
	const draftModeRef = useRef<boolean>(draftMode);
	draftModeRef.current = draftMode;
	const onNavigateCloudRef = useRef(onNavigateCloud);
	onNavigateCloudRef.current = onNavigateCloud;
	const verifiedExportsRef = useRef<Readonly<Record<string, CloudVerifiedExportReceipt>>>(verifiedExports);
	verifiedExportsRef.current = verifiedExports;
	const pendingSubmissionRef = useRef<PendingCloudSubmission | null>(null);
	const pendingInboxBytesByIdRef = useRef<Record<string, number>>({});
	/** A continuation that failed half way: the next try takes the same conversation. */
	const pendingContinuationRef = useRef<{ configKey: string; idempotencyKey: string } | null>(null);
	/** The first privacy lock seen on each conversation. The server never takes one back, so an answer without it is wrong. */
	const seenLocksRef = useRef(new Map<string, CloudDataAccessMode>());
	const latchSeenLock = useCallback((conv: Pick<CloudConversationSummary, "id" | "dataAccessMode">) => {
		if (conv.dataAccessMode !== "unrestricted" && !seenLocksRef.current.has(conv.id)) {
			seenLocksRef.current.set(conv.id, conv.dataAccessMode);
		}
	}, []);
	useEffect(() => {
		if (activeDetail) latchSeenLock(activeDetail);
	}, [activeDetail, latchSeenLock]);

	// Separate contiguous-confirmed vs latest-observed cursors (Astra P2-01 + Opus P2-4):
	// `contiguousConfirmedEntryIdRef` advances ONLY when continuous coverage up to that ID is verified,
	// while `latestObservedEntryIdRef` tracks newer live/snapshot entries seen beyond an unfilled gap.
	// `hasUnfilledGapRef` + `gapResumeCursorRef` stay set across failed catch-up pages or page-limit caps
	// so live entries NEVER jump the confirmed cursor past an unfilled gap.
	const contiguousConfirmedEntryIdRef = useRef<number | undefined>(undefined);
	const latestObservedEntryIdRef = useRef<number | undefined>(undefined);
	const hasUnfilledGapRef = useRef(false);
	const gapResumeCursorRef = useRef<number | undefined>(undefined);
	const catchUpActiveRef = useRef(false);
	const bufferedLiveEntriesRef = useRef<CloudMessageEntry[]>([]);
	const catchUpInFlightRef = useRef<Promise<void> | null>(null);
	const catchUpRerunRef = useRef<{ requested: boolean; gapFromEntry?: number }>({ requested: false });

	const syncPendingInboxBytesForDetail = useCallback((detail: CloudConversationDetail) => {
		if (detail.pendingInboxCount === 0 || detail.status === "idle") {
			delete pendingInboxBytesByIdRef.current[detail.id];
			if (selectedIdRef.current === detail.id) setPendingInboxBytes(0);
		}
	}, []);

	// Sync external route `/workspace/cloud/:conversationId` changes (immediately clearing stale detail on switch).
	useEffect(() => {
		if (!routeConversationId) return;
		if (selectedIdRef.current !== routeConversationId) {
			setActiveDetail(undefined);
			detailRef.current = undefined;
			setMessages([]);
			messagesRef.current = [];
			setHasMoreBefore(false);
			setStreaming(EMPTY_CLOUD_STREAMING);
			setCompacting(false);
			setLoadingDetail(true);
			setPendingInboxBytes(pendingInboxBytesByIdRef.current[routeConversationId] ?? 0);
			if (pendingSubmissionRef.current?.targetConversationId !== routeConversationId) {
				pendingSubmissionRef.current = null;
			}
		}
		setSelectedId(routeConversationId);
		selectedIdRef.current = routeConversationId;
		setDraftMode(false);
		draftModeRef.current = false;
	}, [routeConversationId]);

	const setErrorFromCause = useCallback((cause: unknown) => {
		setActionError(errorMessage(cause));
		const body =
			cause &&
			typeof cause === "object" &&
			"body" in cause &&
			(cause as { body?: unknown }).body &&
			typeof (cause as { body?: unknown }).body === "object"
				? (cause as { body: Record<string, unknown> }).body
				: undefined;
		const code =
			apiErrorCode(cause) ?? (typeof body?.code === "string" ? body.code : typeof body?.error === "string" ? body.error : undefined);
		setActionErrorCode(code);
	}, []);

	const markStorageFull = useCallback((id: string, full: boolean) => {
		setStorageFullIds((prev) => {
			if (prev.has(id) === full) return prev;
			const next = new Set(prev);
			if (full) next.add(id);
			else next.delete(id);
			return next;
		});
	}, []);

	/**
	 * Something failed for conversation `id`, perhaps long after another one was opened: only `id` shows it.
	 * `startedIn` is what was open when it began. A sidebar row can act on a conversation that is not open, and its
	 * failure is said there, under the name of the conversation and without a code that would be taken for the open one's.
	 */
	const reportFailure = useCallback(
		(id: string, cause: unknown, startedIn: string | null = id) => {
			if (isCloudStorageFullError(cause)) {
				markStorageFull(id, true);
				const capacity = cloudStorageCapacityOf(cause.body);
				setActiveDetail((prev) => (prev?.id === id ? { ...prev, ...capacity } : prev));
			}
			const open = selectedIdRef.current ?? null;
			if (open === id) {
				setErrorFromCause(cause);
			} else if (startedIn !== id && open === startedIn) {
				const conv = conversationsRef.current.find((item) => item.id === id);
				setActionError(`${conv ? cloudConversationTitle(conv) : id}: ${errorMessage(cause)}`);
				setActionErrorCode(undefined);
			}
		},
		[markStorageFull, setErrorFromCause],
	);

	const upsertListSummary = useCallback(
		(updated: CloudConversationSummary) => {
			const targetKey = [...CLOUD_CONVERSATIONS_KEY, updated.archived ? "archived" : "active"] as const;
			const otherKey = [...CLOUD_CONVERSATIONS_KEY, updated.archived ? "active" : "archived"] as const;
			// Opus P2-5: never seed an unloaded list query (e.g. Archived before it is opened) with a single
			// partial item + `nextCursor: null` — leave `prev` undefined so opening that filter fetches the full list.
			queryClient.setQueryData<InfiniteData<CloudConversationsPage>>(targetKey, (prev) => {
				if (!prev || prev.pages.length === 0) {
					return prev;
				}
				let found = false;
				const nextPages = prev.pages.map((page) => {
					const idx = page.items.findIndex((item) => item.id === updated.id);
					if (idx < 0) return page;
					found = true;
					return {
						...page,
						items: page.items.map((item, i) => (i === idx ? { ...item, ...updated } : item)),
					};
				});
				if (!found) {
					nextPages[0] = {
						...nextPages[0]!,
						items: [updated, ...nextPages[0]!.items],
					};
				}
				return { ...prev, pages: nextPages };
			});
			queryClient.setQueryData<InfiniteData<CloudConversationsPage>>(otherKey, (prev) => {
				if (!prev) return prev;
				return {
					...prev,
					pages: prev.pages.map((page) => ({
						...page,
						items: page.items.filter((item) => item.id !== updated.id),
					})),
				};
			});
		},
		[queryClient],
	);

	const drafts = useMessageDrafts();
	/** The conversation is deleted, and what was written for it goes too. */
	const removeFromList = useCallback(
		(id: string) => {
			drafts?.forget({ node: CLOUD_NODE_ID, conversation: id });
			queryClient.setQueriesData<InfiniteData<CloudConversationsPage>>({ queryKey: CLOUD_CONVERSATIONS_KEY }, (prev) => {
				if (!prev) return prev;
				return {
					...prev,
					pages: prev.pages.map((page) => ({
						...page,
						items: page.items.filter((item) => item.id !== id),
					})),
				};
			});
		},
		[drafts, queryClient],
	);

	const handleConversationDeleted = useCallback(
		(id: string) => {
			delete pendingInboxBytesByIdRef.current[id];
			markStorageFull(id, false);
			if (pendingSubmissionRef.current?.targetConversationId === id || pendingSubmissionRef.current?.createdConversationId === id) {
				pendingSubmissionRef.current = null;
			}
			setVerifiedExports((prev) => {
				if (!(id in prev)) return prev;
				const next = { ...prev };
				delete next[id];
				verifiedExportsRef.current = next;
				return next;
			});
			setExportNotice((prev) => (prev?.conversationId === id ? null : prev));
			removeFromList(id);
			if (selectedIdRef.current === id) {
				subscriptionRef.current?.close();
				subscriptionRef.current = null;
				contiguousConfirmedEntryIdRef.current = undefined;
				latestObservedEntryIdRef.current = undefined;
				hasUnfilledGapRef.current = false;
				gapResumeCursorRef.current = undefined;
				catchUpActiveRef.current = false;
				bufferedLiveEntriesRef.current = [];
				catchUpInFlightRef.current = null;
				catchUpRerunRef.current = { requested: false };
				setSelectedId(undefined);
				selectedIdRef.current = undefined;
				setDraftMode(true);
				draftModeRef.current = true;
				setActiveDetail(undefined);
				detailRef.current = undefined;
				setMessages([]);
				messagesRef.current = [];
				setHasMoreBefore(false);
				setLoadingDetail(false);
				setPendingInboxBytes(0);
				setStreaming(EMPTY_CLOUD_STREAMING);
				setCompacting(false);
				setTransportMode("closed");
				setActionError(null);
				setActionErrorCode(undefined);
				onNavigateCloudRef.current?.(undefined);
			}
		},
		[markStorageFull, removeFromList],
	);

	const observeEntryId = useCallback((entryId: number | undefined) => {
		if (entryId === undefined || !Number.isSafeInteger(entryId)) return;
		latestObservedEntryIdRef.current =
			latestObservedEntryIdRef.current !== undefined ? Math.max(latestObservedEntryIdRef.current, entryId) : entryId;
	}, []);

	const markUnfilledGap = useCallback((gapFrom: number | undefined) => {
		hasUnfilledGapRef.current = true;
		if (gapFrom !== undefined && Number.isSafeInteger(gapFrom)) {
			gapResumeCursorRef.current = gapResumeCursorRef.current !== undefined ? Math.min(gapResumeCursorRef.current, gapFrom) : gapFrom;
		}
	}, []);

	const hydrateInitial = useCallback(
		async (id: string): Promise<HydrateInitialOutcome> => {
			setLoadingDetail(true);
			contiguousConfirmedEntryIdRef.current = undefined;
			latestObservedEntryIdRef.current = undefined;
			hasUnfilledGapRef.current = false;
			gapResumeCursorRef.current = undefined;
			catchUpActiveRef.current = false;
			bufferedLiveEntriesRef.current = [];
			catchUpRerunRef.current = { requested: false };
			try {
				const [loaded, page] = await Promise.all([
					cloudApi.getConversation(id),
					cloudApi.listMessages(id, { limit: CLOUD_MESSAGES_PAGE_LIMIT }),
				]);
				const detail: CloudConversationDetail = { ...loaded, ...cloudStorageCapacityOf(page) };
				if (selectedIdRef.current !== id) return { status: "cancelled" };
				setActiveDetail(detail);
				detailRef.current = detail;
				syncPendingInboxBytesForDetail(detail);
				upsertListSummary(detail);
				const merged = mergeCloudMessages([], page.items);
				setMessages(merged);
				setHasMoreBefore(Boolean(page.hasMoreBefore));
				const maxId = highestEntryId(merged);
				contiguousConfirmedEntryIdRef.current = maxId;
				latestObservedEntryIdRef.current = maxId;
				if (!isActiveCloudStatus(detail.status)) {
					setStreaming(EMPTY_CLOUD_STREAMING);
					setCompacting(false);
				}
				setLoadingDetail(false);
				return { status: "ok" };
			} catch (cause) {
				if (selectedIdRef.current !== id) return { status: "cancelled" };
				if (isCloudConversationDeletedError(cause)) {
					handleConversationDeleted(id);
					return { status: "deleted" };
				}
				return {
					status: "error",
					retryable: isRetryableInitialLoadError(cause),
					cause,
				};
			}
		},
		[cloudApi, handleConversationDeleted, syncPendingInboxBytesForDetail, upsertListSummary],
	);

	const hydrateIncremental = useCallback(
		async (id: string, opts?: { gapFromEntry?: number }): Promise<void> => {
			// Incremental / gap catch-up: serialize concurrent calls and paginate continuously via `hasMoreAfter`.
			if (catchUpInFlightRef.current) {
				catchUpRerunRef.current.requested = true;
				if (opts?.gapFromEntry !== undefined) {
					catchUpRerunRef.current.gapFromEntry =
						catchUpRerunRef.current.gapFromEntry !== undefined
							? Math.min(catchUpRerunRef.current.gapFromEntry, opts.gapFromEntry)
							: opts.gapFromEntry;
				}
				return catchUpInFlightRef.current;
			}

			const run = (async () => {
				let passIndex = 0;
				do {
					const requestedGap = passIndex === 0 ? opts?.gapFromEntry : catchUpRerunRef.current.gapFromEntry;
					catchUpRerunRef.current = { requested: false };
					passIndex++;
					catchUpActiveRef.current = true;

					const cursorCandidates = [contiguousConfirmedEntryIdRef.current, gapResumeCursorRef.current, requestedGap].filter(
						(v): v is number => typeof v === "number" && Number.isSafeInteger(v),
					);
					const startCursor = cursorCandidates.length > 0 ? Math.min(...cursorCandidates) : undefined;

					const detailSettledPromise = cloudApi.getConversation(id).then(
						(value) => ({ ok: true as const, value }),
						(error: unknown) => ({ ok: false as const, error }),
					);

					try {
						if (startCursor === undefined) {
							const page = await cloudApi.listMessages(id, { limit: CLOUD_MESSAGES_PAGE_LIMIT });
							const detailSettled = await detailSettledPromise;
							if (selectedIdRef.current !== id) return;
							if (!detailSettled.ok) throw detailSettled.error;
							const detail: CloudConversationDetail = { ...detailSettled.value, ...cloudStorageCapacityOf(page) };
							const buffered = bufferedLiveEntriesRef.current.splice(0);
							const combined = buffered.length > 0 ? [...page.items, ...buffered] : page.items;
							setActiveDetail(detail);
							detailRef.current = detail;
							syncPendingInboxBytesForDetail(detail);
							upsertListSummary(detail);
							setMessages((prev) => mergeCloudMessages(prev, combined));
							setHasMoreBefore(Boolean(page.hasMoreBefore));
							const maxId = highestEntryId(combined);
							if (maxId !== undefined) {
								contiguousConfirmedEntryIdRef.current = maxId;
								observeEntryId(maxId);
							}
							hasUnfilledGapRef.current = false;
							gapResumeCursorRef.current = undefined;
							if (!isActiveCloudStatus(detail.status)) {
								setStreaming(EMPTY_CLOUD_STREAMING);
								setCompacting(false);
							}
							continue;
						}

						let cursor = startCursor;
						const collected: CloudMessageEntry[] = [];
						let capacity = cloudStorageCapacityOf(detailRef.current);
						let reachedEnd = false;
						let loopError: unknown;
						try {
							for (let pageCount = 0; pageCount < MAX_CLOUD_CATCHUP_PAGES; pageCount++) {
								const page = await cloudApi.listMessages(id, {
									afterEntry: cursor,
									limit: CLOUD_MESSAGES_PAGE_LIMIT,
								});
								if (selectedIdRef.current !== id) return;
								if (page.items.length > 0) collected.push(...page.items);
								capacity = { ...capacity, ...cloudStorageCapacityOf(page) };
								const pageMaxId = highestEntryId(page.items);
								observeEntryId(pageMaxId);
								const nextCursor =
									typeof page.nextAfterEntry === "number" && page.nextAfterEntry > cursor
										? page.nextAfterEntry
										: pageMaxId !== undefined && pageMaxId > cursor
											? pageMaxId
											: undefined;
								if (nextCursor !== undefined) {
									cursor = nextCursor;
									observeEntryId(cursor);
								}
								if (!page.hasMoreAfter) {
									reachedEnd = true;
									break;
								}
								if (nextCursor === undefined) break;
							}
						} catch (err) {
							loopError = err;
						}

						const detailSettled = await detailSettledPromise;
						if (selectedIdRef.current !== id) return;

						if (
							(loopError && isCloudConversationDeletedError(loopError)) ||
							(!detailSettled.ok && isCloudConversationDeletedError(detailSettled.error))
						) {
							handleConversationDeleted(id);
							return;
						}

						const catchUpComplete = reachedEnd && !loopError;
						const buffered = catchUpComplete ? bufferedLiveEntriesRef.current.splice(0) : [];
						const toMerge = buffered.length > 0 ? [...collected, ...buffered] : collected;
						if (toMerge.length > 0) {
							setMessages((prev) => mergeCloudMessages(prev, toMerge));
						}

						if (catchUpComplete) {
							const bufferedMax = highestEntryId(buffered);
							const nextConfirmed = bufferedMax !== undefined ? Math.max(cursor, bufferedMax) : cursor;
							contiguousConfirmedEntryIdRef.current =
								contiguousConfirmedEntryIdRef.current !== undefined
									? Math.max(contiguousConfirmedEntryIdRef.current, nextConfirmed)
									: nextConfirmed;
							observeEntryId(nextConfirmed);
							hasUnfilledGapRef.current = false;
							gapResumeCursorRef.current = undefined;
						} else {
							// Failed mid-catchup or hit MAX_CLOUD_CATCHUP_PAGES with remaining pages:
							// advance contiguous coverage ONLY up to the last contiguous page fetched (`cursor`),
							// and keep `hasUnfilledGapRef` + `gapResumeCursorRef` armed so live entries NEVER
							// advance `contiguousConfirmedEntryIdRef` past the unfilled gap!
							hasUnfilledGapRef.current = true;
							gapResumeCursorRef.current = cursor;
							if (
								cursor > startCursor &&
								(contiguousConfirmedEntryIdRef.current === undefined || startCursor <= contiguousConfirmedEntryIdRef.current)
							) {
								contiguousConfirmedEntryIdRef.current =
									contiguousConfirmedEntryIdRef.current !== undefined ? Math.max(contiguousConfirmedEntryIdRef.current, cursor) : cursor;
							}
						}

						if (detailSettled.ok) {
							const detail: CloudConversationDetail = { ...detailSettled.value, ...capacity };
							setActiveDetail(detail);
							detailRef.current = detail;
							syncPendingInboxBytesForDetail(detail);
							upsertListSummary(detail);
							if (!isActiveCloudStatus(detail.status)) {
								setStreaming(EMPTY_CLOUD_STREAMING);
								setCompacting(false);
							}
						}
						if (loopError) {
							reportFailure(id, loopError);
							return;
						}
						if (!detailSettled.ok) {
							reportFailure(id, detailSettled.error);
							return;
						}
					} catch (cause) {
						if (selectedIdRef.current === id) {
							if (isCloudConversationDeletedError(cause)) {
								handleConversationDeleted(id);
							} else {
								reportFailure(id, cause);
							}
						}
						return;
					}
				} while (catchUpRerunRef.current.requested && selectedIdRef.current === id);
			})().finally(() => {
				catchUpActiveRef.current = false;
				if (catchUpInFlightRef.current === run) {
					catchUpInFlightRef.current = null;
				}
			});

			catchUpInFlightRef.current = run;
			return run;
		},
		[cloudApi, handleConversationDeleted, observeEntryId, reportFailure, syncPendingInboxBytesForDetail, upsertListSummary],
	);

	const handleSseEvent = useCallback(
		(id: string, frame: CloudSseEvent) => {
			if (selectedIdRef.current !== id) return;
			const payload = frame.data && typeof frame.data === "object" ? (frame.data as Record<string, unknown>) : undefined;

			if (frame.event === "purged") {
				handleConversationDeleted(id);
				return;
			}

			if (frame.event === "resync_required") {
				markUnfilledGap(gapResumeCursorRef.current ?? contiguousConfirmedEntryIdRef.current);
				return;
			}

			if (frame.event === "snapshot" && payload) {
				const convPayload =
					payload.conversation && typeof payload.conversation === "object" ? (payload.conversation as CloudConversationDetail) : undefined;
				if (convPayload) {
					setActiveDetail((prev) => {
						const merged = { ...(prev ?? convPayload), ...convPayload };
						detailRef.current = merged;
						return merged;
					});
					syncPendingInboxBytesForDetail(convPayload);
					upsertListSummary(convPayload);
				} else if (typeof payload.status === "string") {
					setActiveDetail((prev) => {
						if (!prev) return prev;
						const updated: CloudConversationDetail = {
							...prev,
							status: payload.status as CloudConversationStatus,
							...(typeof payload.archiveState === "string"
								? { archiveState: payload.archiveState as CloudConversationDetail["archiveState"] }
								: {}),
							...(typeof payload.dataAccessMode === "string"
								? { dataAccessMode: payload.dataAccessMode as CloudConversationDetail["dataAccessMode"] }
								: {}),
						};
						detailRef.current = updated;
						syncPendingInboxBytesForDetail(updated);
						return updated;
					});
				}
				const rawEntries = Array.isArray(payload.items)
					? payload.items
					: Array.isArray(payload.entries)
						? payload.entries
						: Array.isArray(payload.messages)
							? payload.messages
							: [];
				const normalized = rawEntries
					.map(normalizeSseMessageEntry)
					.filter((item): item is CloudMessageEntry => item !== null)
					.sort((a, b) => a.id - b.id);

				const snapMax = highestEntryId(normalized);
				observeEntryId(snapMax);
				if (typeof payload.lastEntryId === "number" && Number.isSafeInteger(payload.lastEntryId)) {
					observeEntryId(payload.lastEntryId);
				}

				const explicitGapFrom =
					typeof payload.gapFromEntry === "number" && Number.isSafeInteger(payload.gapFromEntry) && payload.gapFromEntry >= 0
						? payload.gapFromEntry
						: undefined;
				const snapshotTruncated = payload.snapshotTruncated === true;
				const hasExplicitGap = snapshotTruncated || explicitGapFrom !== undefined;
				const beforeNum = typeof payload.before === "number" && Number.isSafeInteger(payload.before) ? payload.before : undefined;
				const confirmedCursor = contiguousConfirmedEntryIdRef.current;
				const oldestNormalizedId = normalized.length > 0 ? normalized[0]!.id : undefined;
				const hasInferredGap =
					!hasExplicitGap &&
					confirmedCursor !== undefined &&
					beforeNum !== undefined &&
					beforeNum > confirmedCursor &&
					(oldestNormalizedId === undefined || oldestNormalizedId > confirmedCursor + 1);

				if (hasExplicitGap || hasInferredGap) {
					// Hold contiguous confirmed cursor steady until continuous multi-page catch-up fills the gap.
					markUnfilledGap(explicitGapFrom ?? confirmedCursor);
					catchUpActiveRef.current = true;
					if (hasInferredGap) {
						void hydrateIncremental(id, {
							...(confirmedCursor !== undefined ? { gapFromEntry: confirmedCursor } : {}),
						});
					}
				} else if (normalized.length > 0) {
					if (catchUpActiveRef.current || hasUnfilledGapRef.current) {
						bufferedLiveEntriesRef.current.push(...normalized);
						if (!catchUpActiveRef.current) {
							void hydrateIncremental(id);
						}
					} else {
						setMessages((prev) => mergeCloudMessages(prev, normalized));
						if (snapMax !== undefined) {
							contiguousConfirmedEntryIdRef.current =
								contiguousConfirmedEntryIdRef.current !== undefined ? Math.max(contiguousConfirmedEntryIdRef.current, snapMax) : snapMax;
						}
					}
				}

				// Opus Web P1-1 / P2-1: replace streaming state from every snapshot.
				// Clear immediately whenever snapshot status is not `"running"`.
				// Retain previous text/thinking/tools ONLY when `snapshotTruncated === true` AND status is `"running"`.
				const snapshotStatus: CloudConversationStatus | undefined =
					typeof convPayload?.status === "string"
						? convPayload.status
						: typeof payload.status === "string"
							? (payload.status as CloudConversationStatus)
							: detailRef.current?.status;
				const snapshotIsRunning = snapshotStatus === undefined || isActiveCloudStatus(snapshotStatus);
				if (!snapshotIsRunning) {
					setStreaming(EMPTY_CLOUD_STREAMING);
				} else {
					const liveStream = extractLiveStreamFromSnapshot(payload);
					const liveTools = extractLiveToolsFromSnapshot(payload);
					if (snapshotTruncated) {
						setStreaming((prev) => ({
							text: liveStream.text || prev.text,
							thinking: liveStream.thinking || prev.thinking,
							activeTools: liveTools !== undefined ? liveTools : prev.activeTools,
						}));
					} else {
						setStreaming({
							text: liveStream.text,
							thinking: liveStream.thinking,
							activeTools: liveTools ?? [],
						});
					}
				}
				if (typeof payload.compacting === "boolean") {
					setCompacting(payload.compacting);
				}
				return;
			}

			if ((frame.event === "status" || frame.event === "state" || frame.event === "cloud_conv_status") && payload) {
				const nextStatus = typeof payload.status === "string" ? (payload.status as CloudConversationStatus) : undefined;
				setActiveDetail((prev) => {
					if (!prev) return prev;
					const updated: CloudConversationDetail = {
						...prev,
						...(nextStatus ? { status: nextStatus } : {}),
						...(typeof payload.archiveState === "string"
							? { archiveState: payload.archiveState as CloudConversationDetail["archiveState"] }
							: {}),
						...(typeof payload.lifecycleState === "string"
							? { lifecycleState: payload.lifecycleState as CloudConversationDetail["lifecycleState"] }
							: {}),
						...(typeof payload.dataAccessMode === "string"
							? { dataAccessMode: payload.dataAccessMode as CloudConversationDetail["dataAccessMode"] }
							: {}),
						...(typeof payload.lastError === "string" || payload.lastError === null
							? { lastError: payload.lastError as string | null }
							: {}),
						...(typeof payload.updatedAt === "number" ? { updatedAt: payload.updatedAt } : {}),
					};
					detailRef.current = updated;
					syncPendingInboxBytesForDetail(updated);
					upsertListSummary(updated);
					return updated;
				});
				if (nextStatus && !isActiveCloudStatus(nextStatus)) {
					setStreaming(EMPTY_CLOUD_STREAMING);
				}
				return;
			}

			if (frame.event === "message_update" || frame.event === "text_delta" || frame.event === "thinking_delta" || frame.event === "delta") {
				const sub =
					payload?.assistantMessageEvent && typeof payload.assistantMessageEvent === "object"
						? (payload.assistantMessageEvent as Record<string, unknown>)
						: undefined;
				const deltaKind =
					typeof payload?.kind === "string"
						? payload.kind
						: typeof sub?.type === "string"
							? sub.type
							: typeof payload?.type === "string" && payload.type !== "message_update"
								? payload.type
								: frame.event;
				const delta = typeof sub?.delta === "string" ? sub.delta : typeof payload?.delta === "string" ? payload.delta : "";
				if (delta) {
					if (deltaKind === "thinking_delta") {
						setStreaming((prev) => ({ ...prev, thinking: prev.thinking + delta }));
					} else if (deltaKind === "text_delta" || deltaKind === "delta") {
						setStreaming((prev) => ({ ...prev, text: prev.text + delta }));
					}
				}
				return;
			}

			if (frame.event === "tool_execution_start" && payload) {
				const toolId = String(payload.toolCallId ?? payload.id ?? `tool-${Date.now()}`);
				const toolName = String(payload.toolName ?? payload.name ?? "tool");
				setStreaming((prev) => ({
					...prev,
					activeTools: [...prev.activeTools.filter((t) => t.id !== toolId), { id: toolId, name: toolName, status: "running" }],
				}));
				return;
			}

			if (frame.event === "tool_execution_end" && payload) {
				const toolId = String(payload.toolCallId ?? payload.id ?? "");
				const toolName = typeof payload.toolName === "string" ? payload.toolName : typeof payload.name === "string" ? payload.name : "tool";
				const isError =
					Boolean(payload.isError) ||
					payload.status === "error" ||
					(typeof payload.result === "object" && payload.result !== null && Boolean((payload.result as { isError?: unknown }).isError));
				const detailText = typeof payload.error === "string" ? payload.error : undefined;
				const nextStatus: CloudStreamingTool["status"] = isError ? "error" : "done";
				setStreaming((prev) => {
					const exists = toolId !== "" && prev.activeTools.some((t) => t.id === toolId);
					if (exists) {
						return {
							...prev,
							activeTools: prev.activeTools.map((t) =>
								t.id === toolId ? { ...t, name: toolName || t.name, status: nextStatus, ...(detailText ? { detail: detailText } : {}) } : t,
							),
						};
					}
					const fallbackId = toolId || `tool-${Date.now()}`;
					return {
						...prev,
						activeTools: [
							...prev.activeTools,
							{ id: fallbackId, name: toolName, status: nextStatus, ...(detailText ? { detail: detailText } : {}) },
						],
					};
				});
				return;
			}

			if (
				frame.event === "entry" ||
				frame.event === "entry_append" ||
				frame.event === "entry_appended" ||
				frame.event === "message" ||
				frame.event === "message_end"
			) {
				const entry = normalizeSseMessageEntry(payload?.entry ?? payload);
				if (entry) {
					observeEntryId(entry.id);
					if (catchUpActiveRef.current || hasUnfilledGapRef.current) {
						// Never advance `contiguousConfirmedEntryIdRef` past an unfilled gap (Astra P2-01 / Opus P2-4).
						bufferedLiveEntriesRef.current.push(entry);
					} else {
						setMessages((prev) => mergeCloudMessages(prev, [entry]));
						contiguousConfirmedEntryIdRef.current =
							contiguousConfirmedEntryIdRef.current !== undefined ? Math.max(contiguousConfirmedEntryIdRef.current, entry.id) : entry.id;
					}
					const role = entry.role ?? (entry.message?.role as string | undefined);
					if (role === "assistant") {
						setStreaming(EMPTY_CLOUD_STREAMING);
					}
				} else if (frame.event === "message_end") {
					setStreaming(EMPTY_CLOUD_STREAMING);
					void hydrateIncremental(id);
				}
				return;
			}

			if (frame.event === "compaction_start") {
				setCompacting(true);
				return;
			}

			if (frame.event === "compaction_end") {
				setCompacting(false);
				void hydrateIncremental(id);
				return;
			}

			if (frame.event === "turn_end" || frame.event === "agent_end") {
				setStreaming(EMPTY_CLOUD_STREAMING);
				void hydrateIncremental(id);
				return;
			}

			if (frame.event === "error" && payload) {
				const msg =
					typeof payload.message === "string" ? payload.message : typeof payload.error === "string" ? payload.error : "Cloud run error";
				setActionError(msg);
				setStreaming(EMPTY_CLOUD_STREAMING);
				void hydrateIncremental(id);
			}
		},
		[handleConversationDeleted, hydrateIncremental, markUnfilledGap, observeEntryId, syncPendingInboxBytesForDetail, upsertListSummary],
	);

	// Hydrate (retrying transient initial GET failures such as `503 isolate_busy` honoring `Retry-After`)
	// BEFORE subscribing to the active Cloud conversation stream (SSE or bounded polling fallback).
	useEffect(() => {
		subscriptionRef.current?.close();
		subscriptionRef.current = null;
		contiguousConfirmedEntryIdRef.current = undefined;
		latestObservedEntryIdRef.current = undefined;
		hasUnfilledGapRef.current = false;
		gapResumeCursorRef.current = undefined;
		catchUpActiveRef.current = false;
		bufferedLiveEntriesRef.current = [];
		catchUpInFlightRef.current = null;
		catchUpRerunRef.current = { requested: false };
		setStreaming(EMPTY_CLOUD_STREAMING);
		setCompacting(false);

		if (!enabled || !selectedId || draftMode) {
			setActiveDetail(undefined);
			detailRef.current = undefined;
			setMessages([]);
			messagesRef.current = [];
			setHasMoreBefore(false);
			setLoadingDetail(false);
			setPendingInboxBytes(0);
			setTransportMode("closed");
			return;
		}

		let cancelled = false;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		// Immediately drop any stale `activeDetail` belonging to a previously viewed conversation (Opus P2-5).
		setActiveDetail((prev) => (prev?.id === selectedId ? prev : undefined));
		if (detailRef.current?.id !== selectedId) {
			detailRef.current = undefined;
		}
		setMessages([]);
		messagesRef.current = [];
		setHasMoreBefore(false);
		setPendingInboxBytes(pendingInboxBytesByIdRef.current[selectedId] ?? 0);
		setActionError(null);
		setActionErrorCode(undefined);

		const startInitialLoad = (attempt: number) => {
			void hydrateInitial(selectedId).then((outcome) => {
				if (cancelled || selectedIdRef.current !== selectedId) return;
				if (outcome.status === "cancelled" || outcome.status === "deleted") return;
				if (outcome.status === "error") {
					if (outcome.retryable && attempt < INITIAL_HYDRATE_MAX_RETRIES) {
						setLoadingDetail(true);
						const delayMs = initialLoadRetryDelayMs(outcome.cause, attempt);
						retryTimer = setTimeout(() => {
							retryTimer = undefined;
							if (cancelled || selectedIdRef.current !== selectedId) return;
							startInitialLoad(attempt + 1);
						}, delayMs);
						return;
					}
					setLoadingDetail(false);
					reportFailure(selectedId, outcome.cause);
					return;
				}

				setActionError(null);
				setActionErrorCode(undefined);
				const sub = cloudApi.subscribeEvents(selectedId, {
					sseSupported,
					getAfterEntry: () => gapResumeCursorRef.current ?? contiguousConfirmedEntryIdRef.current,
					isActiveRun: () => isActiveCloudStatus(detailRef.current?.status),
					onEvent: (frame) => handleSseEvent(selectedId, frame),
					onResync: async (_reason, ctx) => {
						if (cancelled || selectedIdRef.current !== selectedId) return;
						await hydrateIncremental(selectedId, {
							...(ctx?.gapFromEntry !== undefined ? { gapFromEntry: ctx.gapFromEntry } : {}),
						});
					},
					onModeChange: (mode) => {
						if (!cancelled) setTransportMode(mode);
					},
					onDeleted: () => {
						if (!cancelled) handleConversationDeleted(selectedId);
					},
					onError: (err) => {
						if (!cancelled && isCloudConversationDeletedError(err)) {
							handleConversationDeleted(selectedId);
						}
					},
				});
				subscriptionRef.current = sub;
			});
		};

		startInitialLoad(0);

		return () => {
			cancelled = true;
			if (retryTimer !== undefined) {
				clearTimeout(retryTimer);
				retryTimer = undefined;
			}
			subscriptionRef.current?.close();
			subscriptionRef.current = null;
			contiguousConfirmedEntryIdRef.current = undefined;
			latestObservedEntryIdRef.current = undefined;
			hasUnfilledGapRef.current = false;
			gapResumeCursorRef.current = undefined;
			catchUpActiveRef.current = false;
			bufferedLiveEntriesRef.current = [];
			catchUpInFlightRef.current = null;
			catchUpRerunRef.current = { requested: false };
		};
	}, [
		cloudApi,
		draftMode,
		enabled,
		handleConversationDeleted,
		handleSseEvent,
		hydrateIncremental,
		hydrateInitial,
		loadRetryNonce,
		reportFailure,
		selectedId,
		sseSupported,
	]);

	// Multi-tab WS `cloud_conv_status` wakeup (RFC-010 §4.3.1–4.3.2).
	useEffect(() => {
		if (!enabled || !client) return;
		return client.onCloudConvStatus((event) => {
			let known = false;
			queryClient.setQueriesData<InfiniteData<CloudConversationsPage>>({ queryKey: CLOUD_CONVERSATIONS_KEY }, (prev) => {
				if (!prev) return prev;
				return {
					...prev,
					pages: prev.pages.map((page) => ({
						...page,
						items: page.items.map((item) => {
							if (item.id !== event.conversationId) return item;
							known = true;
							return {
								...item,
								status: event.status as CloudConversationStatus,
								...(event.archiveState ? { archiveState: event.archiveState as CloudConversationSummary["archiveState"] } : {}),
								...(event.updatedAt !== undefined ? { updatedAt: event.updatedAt } : {}),
							};
						}),
					})),
				};
			});
			if (!known) {
				void queryClient.invalidateQueries({ queryKey: CLOUD_CONVERSATIONS_KEY });
			}
			if (selectedIdRef.current === event.conversationId) {
				setActiveDetail((prev) =>
					prev
						? {
								...prev,
								status: event.status as CloudConversationStatus,
								...(event.archiveState ? { archiveState: event.archiveState as CloudConversationDetail["archiveState"] } : {}),
								...(event.updatedAt !== undefined ? { updatedAt: event.updatedAt } : {}),
							}
						: prev,
				);
				subscriptionRef.current?.wake("cloud_conv_status");
			}
		});
	}, [client, enabled, queryClient]);

	// Focus / visibility / WS reconnect fallback wakeup (RFC-010 §4.3.1).
	const prevSocketStatusRef = useRef<NodesSnapshot["status"]>(socketStatus);
	useEffect(() => {
		const prev = prevSocketStatusRef.current;
		prevSocketStatusRef.current = socketStatus;
		if (!enabled) return;
		if (prev !== "open" && socketStatus === "open") {
			void queryClient.invalidateQueries({ queryKey: CLOUD_CONVERSATIONS_KEY });
			subscriptionRef.current?.wake("ws_reconnect");
		}
	}, [enabled, queryClient, socketStatus]);

	useEffect(() => {
		if (!enabled || typeof window === "undefined") return;
		const onWake = () => {
			if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
			subscriptionRef.current?.wake("window_focus");
			void queryClient.invalidateQueries({ queryKey: CLOUD_CONVERSATIONS_KEY });
		};
		window.addEventListener("focus", onWake);
		window.addEventListener("online", onWake);
		document.addEventListener("visibilitychange", onWake);
		return () => {
			window.removeEventListener("focus", onWake);
			window.removeEventListener("online", onWake);
			document.removeEventListener("visibilitychange", onWake);
		};
	}, [enabled, queryClient]);

	const assertTargetMatchesActive = useCallback((id: string, options?: CloudActionOptions) => {
		if (options?.allowNonSelected) return;
		if (!selectedIdRef.current || selectedIdRef.current !== id || detailRef.current?.id !== id) {
			throw new Error("Active conversation changed while loading; action cancelled.");
		}
	}, []);

	const selectConversation = useCallback(
		(id: string) => {
			const changing = selectedIdRef.current !== id;
			setDraftMode(false);
			draftModeRef.current = false;
			setSelectedId(id);
			selectedIdRef.current = id;
			if (changing) {
				setActiveDetail(undefined);
				detailRef.current = undefined;
				setMessages([]);
				messagesRef.current = [];
				setHasMoreBefore(false);
				setStreaming(EMPTY_CLOUD_STREAMING);
				setCompacting(false);
				setLoadingDetail(true);
				setPendingInboxBytes(pendingInboxBytesByIdRef.current[id] ?? 0);
				if (pendingSubmissionRef.current?.targetConversationId !== id) {
					pendingSubmissionRef.current = null;
				}
			}
			setActionError(null);
			setActionErrorCode(undefined);
			onNavigateCloud?.(id);
		},
		[onNavigateCloud],
	);

	const startNewDraft = useCallback(() => {
		pendingSubmissionRef.current = null;
		setDraftMode(true);
		draftModeRef.current = true;
		setSelectedId(undefined);
		selectedIdRef.current = undefined;
		setActiveDetail(undefined);
		detailRef.current = undefined;
		setMessages([]);
		messagesRef.current = [];
		setHasMoreBefore(false);
		setLoadingDetail(false);
		setPendingInboxBytes(0);
		setStreaming(EMPTY_CLOUD_STREAMING);
		setCompacting(false);
		setActionError(null);
		setActionErrorCode(undefined);
		onNavigateCloud?.(undefined);
	}, [onNavigateCloud]);

	const createAndSend = useCallback(
		async (input: CloudCreateAndSendInput): Promise<CloudConversationDetail> => {
			setSending(true);
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				const normalizedText = toWellFormedString(input.message);
				const delivery: CloudDeliveryMode = "prompt";
				const imageDigest = await computeCloudImageDigest(input.images);
				const createConfigKey = computeCreateConfigKey(input);
				const prev = pendingSubmissionRef.current;

				const sameContent =
					prev !== null && prev.normalizedText === normalizedText && prev.delivery === delivery && prev.imageDigest === imageDigest;
				const sameCreateDraft =
					prev !== null &&
					prev.createConfigKey === createConfigKey &&
					(prev.targetConversationId === undefined || prev.createdConversationId === prev.targetConversationId);

				let submission: PendingCloudSubmission;
				if (sameContent && sameCreateDraft && prev) {
					submission = {
						...prev,
						...(input.requestId ? { requestId: input.requestId } : {}),
					};
				} else if (sameCreateDraft && prev && (prev.createdConversationId || prev.idempotencyKey)) {
					// Opus P2-11: create signature depends ONLY on create parameters (model/provider/tools/mode/language),
					// NOT message text. Editing text after a lost create response reuses the same `Idempotency-Key`
					// (or already-created conversation ID) without creating an orphan conversation, while minting
					// a fresh `requestId` for the modified first message payload.
					submission = {
						...prev,
						requestId: input.requestId ?? generateCloudRequestId(),
						normalizedText,
						delivery,
						imageDigest,
					};
				} else {
					submission = {
						idempotencyKey: generateIdempotencyKey(),
						createConfigKey,
						requestId: input.requestId ?? generateCloudRequestId(),
						normalizedText,
						delivery,
						imageDigest,
					};
				}
				pendingSubmissionRef.current = submission;

				let created = submission.createdConversation;
				if (!submission.createdConversationId || !created) {
					try {
						created = await cloudApi.createConversation(
							{
								...(input.provider ? { provider: input.provider } : {}),
								...(input.model ? { model: input.model } : {}),
								...(input.thinking ? { thinking: input.thinking } : {}),
								...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
								...(input.language ? { language: input.language } : {}),
								...(input.projectId ? { projectId: input.projectId } : {}),
								...(input.tools ? { tools: input.tools } : {}),
								...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
								...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
								...(input.api ? { api: input.api } : {}),
							},
							{ idempotencyKey: submission.idempotencyKey! },
						);
					} catch (cause) {
						if (!isUncertainCloudError(cause)) {
							pendingSubmissionRef.current = null;
						}
						throw cause;
					}
					submission.createdConversationId = created.id;
					submission.createdConversation = created;
					submission.targetConversationId = created.id;
					upsertListSummary(created);
				}

				try {
					await cloudApi.sendMessage(created.id, {
						requestId: submission.requestId,
						message: normalizedText,
						delivery,
						...(input.images && input.images.length > 0 ? { images: input.images } : {}),
					});
				} catch (cause) {
					// `409 idempotency_key_conflict` means the server already accepted this `requestId`: treat as confirmed (`design.md` §A).
					if (!isCloudIdempotencyConflict(cause)) {
						if (!isUncertainCloudError(cause)) {
							// Definitive rejection of the first message: settle pending identity and
							// navigate onto the created conversation (if still in draft) so edits submit there without creating a duplicate.
							pendingSubmissionRef.current = null;
							if (draftModeRef.current && selectedIdRef.current === undefined) {
								setActiveDetail(created);
								detailRef.current = created;
								setDraftMode(false);
								draftModeRef.current = false;
								setSelectedId(created.id);
								selectedIdRef.current = created.id;
								onNavigateCloud?.(created.id);
								if (cause && typeof cause === "object") {
									(cause as { cloudTransitionedConversationId?: string }).cloudTransitionedConversationId = created.id;
								}
							}
						}
						throw cause;
					}
				}

				pendingSubmissionRef.current = null;
				const runningDetail: CloudConversationDetail = { ...created, status: "running", updatedAt: Date.now() };
				upsertListSummary(runningDetail);
				if (draftModeRef.current && selectedIdRef.current === undefined) {
					setActiveDetail(runningDetail);
					detailRef.current = runningDetail;
					setDraftMode(false);
					draftModeRef.current = false;
					setSelectedId(created.id);
					selectedIdRef.current = created.id;
					onNavigateCloud?.(created.id);
					subscriptionRef.current?.wake("submit");
				}
				return runningDetail;
			} catch (cause) {
				if (draftModeRef.current || (cause && typeof cause === "object" && "cloudTransitionedConversationId" in cause)) {
					setErrorFromCause(cause);
				}
				throw cause;
			} finally {
				setSending(false);
			}
		},
		[cloudApi, onNavigateCloud, setErrorFromCause, upsertListSummary],
	);

	const sendMessage = useCallback(
		async (input: CloudSendInput): Promise<void> => {
			const id = selectedIdRef.current;
			if (!id) throw new Error("No Cloud Conversation selected.");
			if (detailRef.current?.id !== id) {
				throw new Error("Active conversation changed while loading; action cancelled.");
			}
			setSending(true);
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				const normalizedText = toWellFormedString(input.message);
				const delivery: CloudDeliveryMode = input.delivery ?? "prompt";
				const imageDigest = await computeCloudImageDigest(input.images);
				const prev = pendingSubmissionRef.current;
				const reuse =
					prev !== null &&
					prev.targetConversationId === id &&
					prev.normalizedText === normalizedText &&
					prev.delivery === delivery &&
					prev.imageDigest === imageDigest;
				const submission: PendingCloudSubmission = reuse
					? { ...prev, ...(input.requestId ? { requestId: input.requestId } : {}) }
					: {
							targetConversationId: id,
							requestId: input.requestId ?? generateCloudRequestId(),
							normalizedText,
							delivery,
							imageDigest,
						};
				pendingSubmissionRef.current = submission;

				let res: Awaited<ReturnType<typeof cloudApi.sendMessage>> | undefined;
				try {
					res = await cloudApi.sendMessage(id, {
						requestId: submission.requestId,
						message: normalizedText,
						...(input.delivery ? { delivery: input.delivery } : {}),
						...(input.images && input.images.length > 0 ? { images: input.images } : {}),
					});
				} catch (sendCause) {
					// `409 idempotency_key_conflict` means the server already has this `requestId`: treat as confirmed (`design.md` §A).
					if (!isCloudIdempotencyConflict(sendCause)) throw sendCause;
				}
				pendingSubmissionRef.current = null;
				markStorageFull(id, false);

				if (res?.queued) {
					const est = estimateCloudMessageWireBytes(normalizedText, input.images ?? [], true);
					const nextBytes = (pendingInboxBytesByIdRef.current[id] ?? 0) + est.wireBytes;
					pendingInboxBytesByIdRef.current[id] = nextBytes;
					if (selectedIdRef.current === id) setPendingInboxBytes(nextBytes);
				}

				setActiveDetail((prevDetail) => {
					if (!prevDetail || prevDetail.id !== id) return prevDetail;
					const nextStatus: CloudConversationStatus =
						prevDetail.status === "running" && res?.queued
							? "running"
							: (res?.status ?? (isActiveCloudStatus(prevDetail.status) ? prevDetail.status : "running"));
					const nextPendingCount = res?.queued ? (prevDetail.pendingInboxCount ?? 0) + 1 : prevDetail.pendingInboxCount;
					const updated: CloudConversationDetail = {
						...prevDetail,
						status: nextStatus,
						lastError: null,
						updatedAt: Date.now(),
						...(nextPendingCount !== undefined ? { pendingInboxCount: nextPendingCount } : {}),
					};
					detailRef.current = updated;
					upsertListSummary(updated);
					return updated;
				});
				subscriptionRef.current?.wake("submit");
			} catch (cause) {
				if (!isUncertainCloudError(cause) && pendingSubmissionRef.current?.targetConversationId === id) {
					pendingSubmissionRef.current = null;
				}
				if (isCloudConversationDeletedError(cause)) {
					handleConversationDeleted(id);
				} else {
					reportFailure(id, cause);
				}
				throw cause;
			} finally {
				setSending(false);
			}
		},
		[cloudApi, handleConversationDeleted, markStorageFull, reportFailure, upsertListSummary],
	);

	const continueInNewConversation = useCallback(
		async (id: string, input: CloudContinueInput): Promise<CloudContinuation> => {
			assertTargetMatchesActive(id);
			const cached = detailRef.current!;
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				let entries: readonly CloudMessageEntry[] = messagesRef.current;
				let more = hasMoreBefore;
				for (let i = 0; more && entries[0] && !hasCloudSummary(entries) && i < MAX_SUMMARY_LOOKBACK_PAGES; i++) {
					const page = await cloudApi.listMessages(id, { beforeEntry: entries[0].id, limit: CLOUD_MESSAGES_PAGE_LIMIT });
					entries = mergeCloudMessages(page.items, entries);
					more = Boolean(page.hasMoreBefore) && page.items.length > 0;
				}

				// A run locks the conversation before it reads anything private, and no event tells us. Asked after the text is
				// fixed, the server knows every lock that the text needs.
				const source = await cloudApi.getConversation(id);
				if (source.id !== id) throw new Error("The server did not describe this conversation, so nothing was carried over.");
				if (!isOwnersCloudConversation(source)) throw new Error("A bot's conversation cannot continue as one of yours.");
				latchSeenLock(cached);
				latchSeenLock(source);
				const mode: CloudDataAccessMode = source.dataAccessMode;
				if ((seenLocksRef.current.get(id) ?? "unrestricted") !== mode) {
					throw new Error("The privacy lock of this conversation is not clear, so nothing was carried over.");
				}
				setActiveDetail((prev) => (prev?.id === id ? { ...prev, dataAccessMode: mode } : prev));

				// Never more than the old one had: what a lock forbids stays off.
				const sameModel = source.provider === cached.provider && source.model === cached.model;
				const config = {
					...(sameModel ? input : {}),
					...(source.provider ? { provider: source.provider } : {}),
					...(source.model ? { model: source.model } : {}),
					...(source.thinking ? { thinking: source.thinking } : {}),
					...(source.language ? { language: source.language } : {}),
					...(source.projectId ? { projectId: source.projectId } : {}),
					tools: {
						memory: source.tools.memory && mode !== "external_tools",
						web: source.tools.web && mode !== "private_memory",
						mcp: source.tools.mcp && mode !== "private_memory",
					},
				};
				const configKey = `${id}:${computeCreateConfigKey(config)}`;
				if (pendingContinuationRef.current?.configKey !== configKey) {
					pendingContinuationRef.current = { configKey, idempotencyKey: generateIdempotencyKey() };
				}
				let conversation: CloudConversationDetail;
				try {
					conversation = await cloudApi.createConversation(config, { idempotencyKey: pendingContinuationRef.current.idempotencyKey });
				} catch (cause) {
					if (!isUncertainCloudError(cause)) pendingContinuationRef.current = null;
					throw cause;
				}
				// A new conversation is only locked when Web or MCP is on. What is carried over needs the old lock before it goes in.
				if (mode !== "unrestricted" && conversation.dataAccessMode !== mode) {
					conversation = await cloudApi.patchConversation(conversation.id, { dataAccessMode: mode });
					if (conversation.dataAccessMode !== mode) {
						throw new Error("The new conversation could not keep the privacy lock of this one, so nothing was carried over.");
					}
				}
				pendingContinuationRef.current = null;
				upsertListSummary(conversation);
				return { conversation, carryOver: buildCloudCarryOver(source.name, entries) };
			} catch (cause) {
				reportFailure(id, cause);
				throw cause;
			}
		},
		[assertTargetMatchesActive, cloudApi, hasMoreBefore, latchSeenLock, reportFailure, upsertListSummary],
	);

	const patchConversation = useCallback(
		async (
			id: string,
			patch: Parameters<CloudApiClient["patchConversation"]>[1],
			options?: CloudActionOptions,
		): Promise<CloudConversationDetail> => {
			assertTargetMatchesActive(id, options);
			const startedIn = selectedIdRef.current ?? null;
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				const updated = await cloudApi.patchConversation(id, patch);
				upsertListSummary(updated);
				if (updated.archived && !showArchivedRef.current) {
					if (selectedIdRef.current === id) {
						setSelectedId(undefined);
						selectedIdRef.current = undefined;
						setDraftMode(true);
						draftModeRef.current = true;
						setActiveDetail(undefined);
						detailRef.current = undefined;
						onNavigateCloud?.(undefined);
					}
				} else if (selectedIdRef.current === id) {
					setActiveDetail((prev) => {
						const merged = { ...(prev ?? updated), ...updated };
						detailRef.current = merged;
						return merged;
					});
				}
				return updated;
			} catch (cause) {
				if (isCloudConversationDeletedError(cause)) {
					handleConversationDeleted(id);
				} else {
					reportFailure(id, cause, startedIn);
				}
				throw cause;
			}
		},
		[assertTargetMatchesActive, cloudApi, handleConversationDeleted, onNavigateCloud, reportFailure, upsertListSummary],
	);

	const sendCommand = useCallback(
		async (id: string, command: CloudCommandRequest, options?: CloudActionOptions): Promise<void> => {
			assertTargetMatchesActive(id, options);
			const startedIn = selectedIdRef.current ?? null;
			setActionError(null);
			setActionErrorCode(undefined);
			if (command.type === "compact") setCompacting(true);
			try {
				const res = await cloudApi.sendCommand(id, command);
				const nextStatus = res.status ?? (command.type === "continue" ? "running" : undefined);
				if (nextStatus && selectedIdRef.current === id) {
					setActiveDetail((prev) => {
						if (!prev || prev.id !== id) return prev;
						const updated = { ...prev, status: nextStatus };
						detailRef.current = updated;
						return updated;
					});
				}
				subscriptionRef.current?.wake(`command:${command.type}`);
				if (command.type !== "compact") {
					await hydrateIncremental(id);
				}
			} catch (cause) {
				if (command.type === "compact" && selectedIdRef.current === id) setCompacting(false);
				if (isCloudConversationDeletedError(cause)) {
					handleConversationDeleted(id);
				} else {
					reportFailure(id, cause, startedIn);
				}
				throw cause;
			}
		},
		[assertTargetMatchesActive, cloudApi, handleConversationDeleted, hydrateIncremental, reportFailure],
	);

	const repairArchive = useCallback(
		async (id: string, options?: CloudActionOptions): Promise<void> => {
			assertTargetMatchesActive(id, options);
			const startedIn = selectedIdRef.current ?? null;
			setRepairing(true);
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				const res = await cloudApi.repairArchive(id);
				setActiveDetail((prev) => {
					if (!prev || prev.id !== id) return prev;
					const updated: CloudConversationDetail = {
						...prev,
						sessionId: res.sessionId,
						archiveEpoch: res.archiveEpoch,
						repairState: res.repairState,
						archiveState: res.archiveState ?? "pending",
					};
					detailRef.current = updated;
					return updated;
				});
				await queryClient.invalidateQueries({ queryKey: CLOUD_CONVERSATIONS_KEY });
			} catch (cause) {
				if (isCloudConversationDeletedError(cause)) {
					handleConversationDeleted(id);
				} else {
					reportFailure(id, cause, startedIn);
				}
				throw cause;
			} finally {
				setRepairing(false);
			}
		},
		[assertTargetMatchesActive, cloudApi, handleConversationDeleted, queryClient, reportFailure],
	);

	const sealConversation = useCallback(
		async (id: string, options?: CloudActionOptions): Promise<void> => {
			assertTargetMatchesActive(id, options);
			const startedIn = selectedIdRef.current ?? null;
			setSealing(true);
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				const res = await cloudApi.sealConversation(id);
				setVerifiedExports((prev) => {
					if (!(id in prev)) return prev;
					const next = { ...prev };
					delete next[id];
					verifiedExportsRef.current = next;
					return next;
				});
				setActiveDetail((prev) => {
					if (!prev || prev.id !== id) return prev;
					const updated: CloudConversationDetail = {
						...prev,
						lifecycleState: res.lifecycleState,
						sealedEntryId: res.sealedEntryId,
						sealedEntryCount: res.sealedEntryCount,
						sealedInboxCount: res.sealedInboxCount,
						sealedSha256: res.sealedSha256,
						status: "idle",
					};
					detailRef.current = updated;
					upsertListSummary(updated);
					return updated;
				});
				setStreaming(EMPTY_CLOUD_STREAMING);
			} catch (cause) {
				if (isCloudConversationDeletedError(cause)) {
					handleConversationDeleted(id);
				} else {
					reportFailure(id, cause, startedIn);
				}
				throw cause;
			} finally {
				setSealing(false);
			}
		},
		[assertTargetMatchesActive, cloudApi, handleConversationDeleted, reportFailure, upsertListSummary],
	);

	const exportConversation = useCallback(
		async (id: string, options?: CloudActionOptions): Promise<CloudExportResult> => {
			assertTargetMatchesActive(id, options);
			const startedIn = selectedIdRef.current ?? null;
			setExporting(true);
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				const result = await cloudApi.exportConversation(id);
				let known: CloudConversationSummary | undefined =
					detailRef.current?.id === id ? detailRef.current : conversationsRef.current.find((item) => item.id === id);
				if (known?.lifecycleState === "sealed" && (known.sealedEntryId == null || !known.sealedSha256)) {
					try {
						known = await cloudApi.getConversation(id);
					} catch {
						// Fail closed during verification below if manifest cannot be read.
					}
				}
				const expected =
					known?.lifecycleState === "sealed"
						? {
								sealedEntryId: known.sealedEntryId ?? null,
								sealedSha256: known.sealedSha256 ?? null,
								...(typeof known.sealedEntryCount === "number" && typeof known.sealedInboxCount === "number"
									? {
											sealedEntryCount: known.sealedEntryCount,
											sealedInboxCount: known.sealedInboxCount,
										}
									: {}),
							}
						: undefined;

				const verification = await verifyCloudExportResult(result, expected);
				if (verification.verified) {
					triggerCloudExportDownload(id, result);
					setVerifiedExports((prev) => {
						const next = { ...prev, [id]: verification };
						verifiedExportsRef.current = next;
						return next;
					});
					setExportNotice({
						conversationId: id,
						count: verification.count,
						sealedEntryId: verification.sealedEntryId,
						sha256: verification.sealedSha256,
						incomplete: false,
						verified: true,
						verificationError: null,
					});
				} else {
					setVerifiedExports((prev) => {
						if (!(id in prev)) return prev;
						const next = { ...prev };
						delete next[id];
						verifiedExportsRef.current = next;
						return next;
					});
					if (result.incomplete) {
						triggerCloudExportDownload(id, result);
					}
					setExportNotice({
						conversationId: id,
						count: result.count,
						sealedEntryId: result.sealedEntryId,
						sha256: result.sha256,
						incomplete: result.incomplete,
						verified: false,
						verificationError: verification.reason,
					});
					const code = result.incomplete ? "export_incomplete" : "export_verification_failed";
					reportFailure(id, errorWithCode(verification.reason, code), startedIn);
				}
				return result;
			} catch (cause) {
				if (isCloudConversationDeletedError(cause)) {
					handleConversationDeleted(id);
				} else {
					reportFailure(id, cause, startedIn);
				}
				throw cause;
			} finally {
				setExporting(false);
			}
		},
		[assertTargetMatchesActive, cloudApi, handleConversationDeleted, reportFailure],
	);

	const hasVerifiedExport = useCallback(
		(conv: Pick<CloudConversationSummary, "id" | "lifecycleState" | "sealedEntryId" | "sealedSha256"> | undefined): boolean => {
			if (!conv) return false;
			return matchesVerifiedCloudExport(verifiedExports[conv.id], conv);
		},
		[verifiedExports],
	);

	const deleteConversation = useCallback(
		async (
			conv: Pick<CloudConversationSummary, "id" | "lifecycleState" | "sealedEntryId" | "sealedSha256">,
			options?: CloudActionOptions,
		): Promise<void> => {
			const startedIn = selectedIdRef.current ?? null;
			setActionError(null);
			setActionErrorCode(undefined);

			const requiresVerifiedReceipt = conv.lifecycleState === "sealed" || drainMode;
			let deleteOptions: { expectedSealedEntryId: number; expectedSealedSha256: string } | undefined;
			if (requiresVerifiedReceipt) {
				if (conv.lifecycleState !== "sealed") {
					const msg = "Seal, export, and verify this conversation's NDJSON checksum before deleting in drain mode.";
					const refusal = errorWithCode(msg, "export_verification_required");
					reportFailure(conv.id, refusal, startedIn);
					throw refusal;
				}
				const receipt = verifiedExportsRef.current[conv.id];
				if (!matchesVerifiedCloudExport(receipt, conv)) {
					const msg = "Export and verify this sealed conversation's NDJSON checksum before deleting.";
					const refusal = errorWithCode(msg, "export_verification_required");
					reportFailure(conv.id, refusal, startedIn);
					throw refusal;
				}
				deleteOptions = {
					expectedSealedEntryId: receipt.sealedEntryId,
					expectedSealedSha256: receipt.sealedSha256,
				};
			}

			assertTargetMatchesActive(conv.id, options);

			try {
				await cloudApi.deleteConversation(conv.id, deleteOptions);
				delete pendingInboxBytesByIdRef.current[conv.id];
				markStorageFull(conv.id, false);
				if (pendingSubmissionRef.current?.targetConversationId === conv.id) {
					pendingSubmissionRef.current = null;
				}
				setVerifiedExports((prev) => {
					if (!(conv.id in prev)) return prev;
					const next = { ...prev };
					delete next[conv.id];
					verifiedExportsRef.current = next;
					return next;
				});
				removeFromList(conv.id);
				if (selectedIdRef.current === conv.id) {
					setSelectedId(undefined);
					selectedIdRef.current = undefined;
					setDraftMode(true);
					setActiveDetail(undefined);
					detailRef.current = undefined;
					setMessages([]);
					messagesRef.current = [];
					setPendingInboxBytes(0);
					setStreaming(EMPTY_CLOUD_STREAMING);
					onNavigateCloud?.(undefined);
				}
			} catch (cause) {
				reportFailure(conv.id, cause, startedIn);
				throw cause;
			}
		},
		[assertTargetMatchesActive, cloudApi, drainMode, markStorageFull, onNavigateCloud, removeFromList, reportFailure],
	);

	const { hasNextPage, isFetchingNextPage, fetchNextPage } = listQuery;
	const loadMoreConversations = useCallback(async () => {
		if (!hasNextPage || isFetchingNextPage) return;
		await fetchNextPage();
	}, [fetchNextPage, hasNextPage, isFetchingNextPage]);

	const loadEarlierMessages = useCallback(async () => {
		const id = selectedIdRef.current;
		const oldest = messagesRef.current[0]?.id;
		if (!id || detailRef.current?.id !== id || oldest === undefined || loadingMore) return;
		setLoadingMore(true);
		try {
			const page = await cloudApi.listMessages(id, { beforeEntry: oldest, limit: CLOUD_MESSAGES_PAGE_LIMIT });
			if (selectedIdRef.current !== id) return;
			setMessages((prev) => mergeCloudMessages(page.items, prev));
			setHasMoreBefore(Boolean(page.hasMoreBefore));
		} catch (cause) {
			if (isCloudConversationDeletedError(cause)) {
				handleConversationDeleted(id);
			} else {
				reportFailure(id, cause);
			}
		} finally {
			setLoadingMore(false);
		}
	}, [cloudApi, handleConversationDeleted, loadingMore, reportFailure]);

	const retryLoadActive = useCallback(() => {
		if (!selectedIdRef.current || draftModeRef.current) return;
		setActionError(null);
		setActionErrorCode(undefined);
		setLoadingDetail(true);
		setLoadRetryNonce((n) => n + 1);
	}, []);

	const refreshList = useCallback(async () => {
		await queryClient.invalidateQueries({ queryKey: CLOUD_CONVERSATIONS_KEY });
	}, [queryClient]);

	const refreshModels = useCallback(async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: CLOUD_MODELS_KEY }),
			queryClient.invalidateQueries({ queryKey: CLOUD_QUOTA_KEY }),
		]);
	}, [queryClient]);

	const fetchQuota = useCallback(
		async (signal?: AbortSignal): Promise<MagpieQuotaReport | undefined> => {
			if (!enabled) return undefined;
			const result = await queryClient.fetchQuery<MagpieQuotaReport | null>({
				queryKey: CLOUD_QUOTA_KEY,
				queryFn: async ({ signal: querySignal }) => (await cloudApi.getMagpieQuota(signal ?? querySignal)) ?? null,
				staleTime: 30_000,
			});
			return result ?? undefined;
		},
		[cloudApi, enabled, queryClient],
	);

	const activeSummary = useMemo(
		() => (selectedId ? conversations.find((item) => item.id === selectedId) : undefined),
		[conversations, selectedId],
	);

	// Never expose stale `activeDetail` belonging to a previously selected conversation (Opus P2-5).
	const resolvedActiveDetail = useMemo(
		() => (!draftMode && selectedId && activeDetail?.id === selectedId ? activeDetail : undefined),
		[activeDetail, draftMode, selectedId],
	);

	return {
		enabled,
		capabilities,
		cloudMode,
		drainMode,
		pauseExec,
		acceptNew,
		canSeal,
		conversations,
		showArchived,
		setShowArchived,
		hasMoreConversations: Boolean(hasNextPage),
		loadingMoreConversations: isFetchingNextPage,
		loadMoreConversations,
		loadingList: listQuery.isPending,
		listError: listQuery.error,
		models: modelsQuery.data,
		loadingModels: modelsQuery.isPending,
		modelsError: modelsQuery.error ? errorMessage(modelsQuery.error) : null,
		modelsErrorCode: modelsQuery.error ? apiErrorCode(modelsQuery.error) : undefined,
		fetchQuota,
		selectedId,
		draftMode,
		activeSummary,
		activeDetail: resolvedActiveDetail,
		messages,
		hasMoreBefore,
		loadingDetail,
		loadingMore,
		streaming,
		transportMode,
		sending,
		compacting,
		repairing,
		sealing,
		exporting,
		actionError,
		actionErrorCode,
		storageFull: selectedId !== undefined && storageFullIds.has(selectedId),
		exportNotice,
		verifiedExports,
		pendingInboxBytes,
		hasVerifiedExport,
		selectConversation,
		startNewDraft,
		createAndSend,
		sendMessage,
		continueInNewConversation,
		patchConversation,
		sendCommand,
		repairArchive,
		sealConversation,
		exportConversation,
		deleteConversation,
		loadEarlierMessages,
		retryLoadActive,
		refreshList,
		refreshModels,
		clearError: () => {
			setActionError(null);
			setActionErrorCode(undefined);
		},
		clearExportNotice: () => setExportNotice(null),
	};
}
