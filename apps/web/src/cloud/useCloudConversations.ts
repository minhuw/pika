import type { AgentThinkingLevel, ServiceTier } from "@pika/protocol";
import { type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "../lib/api";
import {
	CloudApiClient,
	type CloudCommandRequest,
	type CloudConversationDetail,
	type CloudConversationStatus,
	type CloudConversationSummary,
	type CloudConversationsPage,
	type CloudConversationTools,
	type CloudDeliveryMode,
	type CloudEventSubscription,
	type CloudExportResult,
	type CloudImageAttachment,
	type CloudMessageEntry,
	type CloudModelsResponse,
	type CloudSseEvent,
	type CloudTransportMode,
	type CloudVerifiedExportReceipt,
	extractLiveStreamFromSnapshot,
	extractLiveToolsFromSnapshot,
	generateCloudRequestId,
	generateIdempotencyKey,
	matchesVerifiedCloudExport,
	normalizeCloudMessageEntry,
	triggerCloudExportDownload,
	verifyCloudExportResult,
} from "../lib/cloud";
import {
	canSealCloudConversations,
	invalidateHealthOnDegradedStatus,
	isCloudDrainMode,
} from "../lib/relay";
import type { CloudCapability, CloudMode } from "../lib/types";
import type { NodesClient, NodesSnapshot } from "../nodes/client";

export const CLOUD_CONVERSATIONS_KEY = ["cloud", "conversations"] as const;
export const CLOUD_MODELS_KEY = ["cloud", "models"] as const;

const CLOUD_MESSAGES_PAGE_LIMIT = 100;
const MAX_CLOUD_CATCHUP_PAGES = 50;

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
	provider?: string;
	model?: string;
	thinking?: AgentThinkingLevel;
	serviceTier?: ServiceTier;
	language?: string;
	tools?: Partial<CloudConversationTools>;
}

export interface CloudSendInput {
	message: string;
	images?: CloudImageAttachment[];
	delivery?: CloudDeliveryMode;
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

export function cloudConversationTitle(conv: Pick<CloudConversationSummary, "name" | "id">): string {
	const name = conv.name?.trim();
	return name ? name : "Untitled conversation";
}

export function isActiveCloudStatus(status: CloudConversationStatus | undefined): boolean {
	return status === "running" || status === "queued";
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function mergeCloudMessages(
	existing: readonly CloudMessageEntry[],
	incoming: readonly CloudMessageEntry[],
): CloudMessageEntry[] {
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
	exportNotice: CloudExportNotice | null;
	verifiedExports: Readonly<Record<string, CloudVerifiedExportReceipt>>;
	hasVerifiedExport: (
		conv: Pick<CloudConversationSummary, "id" | "lifecycleState" | "sealedEntryId" | "sealedSha256"> | undefined,
	) => boolean;
	selectConversation: (id: string) => void;
	startNewDraft: () => void;
	createAndSend: (input: CloudCreateAndSendInput) => Promise<CloudConversationDetail>;
	sendMessage: (input: CloudSendInput) => Promise<void>;
	patchConversation: (id: string, patch: Parameters<CloudApiClient["patchConversation"]>[1]) => Promise<CloudConversationDetail>;
	sendCommand: (id: string, command: CloudCommandRequest) => Promise<void>;
	repairArchive: (id: string) => Promise<void>;
	sealConversation: (id: string) => Promise<void>;
	exportConversation: (id: string) => Promise<CloudExportResult>;
	deleteConversation: (conv: Pick<CloudConversationSummary, "id" | "lifecycleState" | "sealedEntryId" | "sealedSha256">) => Promise<void>;
	loadEarlierMessages: () => Promise<void>;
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

	const listQueryKey = useMemo(
		() => [...CLOUD_CONVERSATIONS_KEY, showArchived ? "archived" : "active"] as const,
		[showArchived],
	);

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
	const [exportNotice, setExportNotice] = useState<CloudExportNotice | null>(null);
	const [verifiedExports, setVerifiedExports] = useState<Readonly<Record<string, CloudVerifiedExportReceipt>>>({});

	const subscriptionRef = useRef<CloudEventSubscription | null>(null);
	const messagesRef = useRef<CloudMessageEntry[]>(messages);
	messagesRef.current = messages;
	const detailRef = useRef<CloudConversationDetail | undefined>(activeDetail);
	detailRef.current = activeDetail;
	const selectedIdRef = useRef<string | undefined>(selectedId);
	selectedIdRef.current = selectedId;
	const verifiedExportsRef = useRef<Readonly<Record<string, CloudVerifiedExportReceipt>>>(verifiedExports);
	verifiedExportsRef.current = verifiedExports;

	// Contiguous catch-up cursor & live-entry buffer (RFC-010 P1-04):
	// `syncedAfterEntryRef` advances ONLY once continuous coverage up to that ID is verified,
	// so truncated SSE snapshots or in-flight live appends never jump over missed entries.
	const syncedAfterEntryRef = useRef<number | undefined>(undefined);
	const catchUpActiveRef = useRef(false);
	const bufferedLiveEntriesRef = useRef<CloudMessageEntry[]>([]);
	const catchUpInFlightRef = useRef<Promise<void> | null>(null);
	const catchUpRerunRef = useRef<{ requested: boolean; gapFromEntry?: number }>({ requested: false });

	// Sync external route `/workspace/cloud/:conversationId` changes.
	useEffect(() => {
		if (!routeConversationId) return;
		setSelectedId(routeConversationId);
		setDraftMode(false);
	}, [routeConversationId]);

	const setErrorFromCause = useCallback((cause: unknown) => {
		setActionError(errorMessage(cause));
		const body =
			cause && typeof cause === "object" && "body" in cause && (cause as { body?: unknown }).body && typeof (cause as { body?: unknown }).body === "object"
				? ((cause as { body: Record<string, unknown> }).body)
				: undefined;
		const code = typeof body?.code === "string" ? body.code : typeof body?.error === "string" ? body.error : undefined;
		setActionErrorCode(code);
	}, []);

	const upsertListSummary = useCallback(
		(updated: CloudConversationSummary) => {
			const targetKey = [...CLOUD_CONVERSATIONS_KEY, updated.archived ? "archived" : "active"] as const;
			const otherKey = [...CLOUD_CONVERSATIONS_KEY, updated.archived ? "active" : "archived"] as const;
			queryClient.setQueryData<InfiniteData<CloudConversationsPage>>(targetKey, (prev) => {
				if (!prev || prev.pages.length === 0) {
					return { pages: [{ items: [updated], nextCursor: null }], pageParams: [undefined] };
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

	const removeFromList = useCallback(
		(id: string) => {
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
		[queryClient],
	);

	const hydrateConversation = useCallback(
		async (id: string, opts?: { incremental?: boolean; gapFromEntry?: number }) => {
			const isIncremental = Boolean(opts?.incremental);
			if (!isIncremental) {
				setLoadingDetail(true);
				syncedAfterEntryRef.current = undefined;
				catchUpActiveRef.current = false;
				bufferedLiveEntriesRef.current = [];
				catchUpRerunRef.current = { requested: false };
				try {
					const [detail, page] = await Promise.all([
						cloudApi.getConversation(id),
						cloudApi.listMessages(id, { limit: CLOUD_MESSAGES_PAGE_LIMIT }),
					]);
					if (selectedIdRef.current !== id) return;
					setActiveDetail(detail);
					upsertListSummary(detail);
					const merged = mergeCloudMessages([], page.items);
					setMessages(merged);
					setHasMoreBefore(Boolean(page.hasMoreBefore));
					syncedAfterEntryRef.current = highestEntryId(merged);
					if (!isActiveCloudStatus(detail.status)) {
						setStreaming(EMPTY_CLOUD_STREAMING);
						setCompacting(false);
					}
				} catch (cause) {
					if (selectedIdRef.current === id) setErrorFromCause(cause);
				} finally {
					if (selectedIdRef.current === id) setLoadingDetail(false);
				}
				return;
			}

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

					const startCursor =
						requestedGap !== undefined
							? syncedAfterEntryRef.current !== undefined
								? Math.min(syncedAfterEntryRef.current, requestedGap)
								: requestedGap
							: syncedAfterEntryRef.current;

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
							const detail = detailSettled.value;
							const buffered = bufferedLiveEntriesRef.current.splice(0);
							const combined = buffered.length > 0 ? [...page.items, ...buffered] : page.items;
							setActiveDetail(detail);
							upsertListSummary(detail);
							setMessages((prev) => mergeCloudMessages(prev, combined));
							setHasMoreBefore(Boolean(page.hasMoreBefore));
							const maxId = highestEntryId(combined);
							if (maxId !== undefined) syncedAfterEntryRef.current = maxId;
							if (!isActiveCloudStatus(detail.status)) {
								setStreaming(EMPTY_CLOUD_STREAMING);
								setCompacting(false);
							}
							continue;
						}

						let cursor = startCursor;
						const collected: CloudMessageEntry[] = [];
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
								const pageMaxId = highestEntryId(page.items);
								const nextCursor =
									typeof page.nextAfterEntry === "number" && page.nextAfterEntry > cursor
										? page.nextAfterEntry
										: pageMaxId !== undefined && pageMaxId > cursor
											? pageMaxId
											: undefined;
								if (nextCursor !== undefined) cursor = nextCursor;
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

						const buffered = reachedEnd && !loopError ? bufferedLiveEntriesRef.current.splice(0) : [];
						const toMerge = buffered.length > 0 ? [...collected, ...buffered] : collected;
						if (toMerge.length > 0) {
							setMessages((prev) => mergeCloudMessages(prev, toMerge));
						}
						if (cursor > startCursor || (reachedEnd && buffered.length > 0)) {
							const bufferedMax = reachedEnd && !loopError ? highestEntryId(buffered) : undefined;
							const nextSynced = bufferedMax !== undefined ? Math.max(cursor, bufferedMax) : cursor;
							syncedAfterEntryRef.current =
								syncedAfterEntryRef.current !== undefined
									? Math.max(syncedAfterEntryRef.current, nextSynced)
									: nextSynced;
						}

						if (detailSettled.ok) {
							const detail = detailSettled.value;
							setActiveDetail(detail);
							upsertListSummary(detail);
							if (!isActiveCloudStatus(detail.status)) {
								setStreaming(EMPTY_CLOUD_STREAMING);
								setCompacting(false);
							}
						}
						if (loopError) {
							setErrorFromCause(loopError);
							return;
						}
						if (!detailSettled.ok) {
							setErrorFromCause(detailSettled.error);
							return;
						}
					} catch (cause) {
						if (selectedIdRef.current === id) setErrorFromCause(cause);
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
		[cloudApi, setErrorFromCause, upsertListSummary],
	);

	const handleSseEvent = useCallback(
		(id: string, frame: CloudSseEvent) => {
			if (selectedIdRef.current !== id) return;
			const payload = frame.data && typeof frame.data === "object" ? (frame.data as Record<string, unknown>) : undefined;

			if (frame.event === "snapshot" && payload) {
				if (payload.conversation && typeof payload.conversation === "object") {
					const conv = payload.conversation as CloudConversationDetail;
					setActiveDetail((prev) => ({ ...(prev ?? conv), ...conv }));
					upsertListSummary(conv);
				} else if (typeof payload.status === "string") {
					setActiveDetail((prev) =>
						prev
							? {
									...prev,
									status: payload.status as CloudConversationStatus,
									...(typeof payload.archiveState === "string" ? { archiveState: payload.archiveState as CloudConversationDetail["archiveState"] } : {}),
									...(typeof payload.dataAccessMode === "string"
										? { dataAccessMode: payload.dataAccessMode as CloudConversationDetail["dataAccessMode"] }
										: {}),
								}
							: prev,
					);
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

				const explicitGapFrom =
					typeof payload.gapFromEntry === "number" &&
					Number.isSafeInteger(payload.gapFromEntry) &&
					payload.gapFromEntry >= 0
						? payload.gapFromEntry
						: undefined;
				const hasExplicitGap = payload.snapshotTruncated === true || explicitGapFrom !== undefined;
				const beforeNum =
					typeof payload.before === "number" && Number.isSafeInteger(payload.before) ? payload.before : undefined;
				const syncedCursor = syncedAfterEntryRef.current;
				const oldestNormalizedId = normalized.length > 0 ? normalized[0]!.id : undefined;
				const hasInferredGap =
					!hasExplicitGap &&
					syncedCursor !== undefined &&
					beforeNum !== undefined &&
					beforeNum > syncedCursor &&
					(oldestNormalizedId === undefined || oldestNormalizedId > syncedCursor + 1);

				if (hasExplicitGap || hasInferredGap) {
					// Hold live cursor steady until continuous multi-page catch-up fills the gap.
					catchUpActiveRef.current = true;
					if (hasInferredGap) {
						void hydrateConversation(id, { incremental: true, gapFromEntry: syncedCursor });
					}
				} else if (normalized.length > 0) {
					if (catchUpActiveRef.current) {
						bufferedLiveEntriesRef.current.push(...normalized);
					} else {
						setMessages((prev) => mergeCloudMessages(prev, normalized));
						const snapMax = highestEntryId(normalized);
						if (snapMax !== undefined) {
							syncedAfterEntryRef.current =
								syncedAfterEntryRef.current !== undefined
									? Math.max(syncedAfterEntryRef.current, snapMax)
									: snapMax;
						}
					}
				}

				const liveStream = extractLiveStreamFromSnapshot(payload);
				const liveTools = extractLiveToolsFromSnapshot(payload);
				if (liveStream.text || liveStream.thinking || liveTools !== undefined) {
					setStreaming((prev) => ({
						text: liveStream.text || prev.text,
						thinking: liveStream.thinking || prev.thinking,
						activeTools: liveTools !== undefined ? liveTools : prev.activeTools,
					}));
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
						...(typeof payload.archiveState === "string" ? { archiveState: payload.archiveState as CloudConversationDetail["archiveState"] } : {}),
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
				const toolName =
					typeof payload.toolName === "string"
						? payload.toolName
						: typeof payload.name === "string"
							? payload.name
							: "tool";
				const isError =
					Boolean(payload.isError) ||
					payload.status === "error" ||
					(typeof payload.result === "object" &&
						payload.result !== null &&
						Boolean((payload.result as { isError?: unknown }).isError));
				const detailText = typeof payload.error === "string" ? payload.error : undefined;
				const nextStatus: CloudStreamingTool["status"] = isError ? "error" : "done";
				setStreaming((prev) => {
					const exists = toolId !== "" && prev.activeTools.some((t) => t.id === toolId);
					if (exists) {
						return {
							...prev,
							activeTools: prev.activeTools.map((t) =>
								t.id === toolId
									? { ...t, name: toolName || t.name, status: nextStatus, ...(detailText ? { detail: detailText } : {}) }
									: t,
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
					if (catchUpActiveRef.current) {
						bufferedLiveEntriesRef.current.push(entry);
					} else {
						setMessages((prev) => mergeCloudMessages(prev, [entry]));
						syncedAfterEntryRef.current =
							syncedAfterEntryRef.current !== undefined
								? Math.max(syncedAfterEntryRef.current, entry.id)
								: entry.id;
					}
					const role = entry.role ?? (entry.message?.role as string | undefined);
					if (role === "assistant") {
						setStreaming(EMPTY_CLOUD_STREAMING);
					}
				} else if (frame.event === "message_end") {
					setStreaming(EMPTY_CLOUD_STREAMING);
					void hydrateConversation(id, { incremental: true });
				}
				return;
			}

			if (frame.event === "compaction_start") {
				setCompacting(true);
				return;
			}

			if (frame.event === "compaction_end") {
				setCompacting(false);
				void hydrateConversation(id, { incremental: true });
				return;
			}

			if (frame.event === "turn_end" || frame.event === "agent_end") {
				setStreaming(EMPTY_CLOUD_STREAMING);
				void hydrateConversation(id, { incremental: true });
				return;
			}

			if (frame.event === "error" && payload) {
				const msg = typeof payload.message === "string" ? payload.message : typeof payload.error === "string" ? payload.error : "Cloud run error";
				setActionError(msg);
				setStreaming(EMPTY_CLOUD_STREAMING);
				void hydrateConversation(id, { incremental: true });
			}
		},
		[hydrateConversation, upsertListSummary],
	);

	// Hydrate + subscribe to active Cloud conversation stream (SSE or bounded polling fallback).
	useEffect(() => {
		subscriptionRef.current?.close();
		subscriptionRef.current = null;
		syncedAfterEntryRef.current = undefined;
		catchUpActiveRef.current = false;
		bufferedLiveEntriesRef.current = [];
		catchUpInFlightRef.current = null;
		catchUpRerunRef.current = { requested: false };
		setStreaming(EMPTY_CLOUD_STREAMING);
		setCompacting(false);

		if (!enabled || !selectedId || draftMode) {
			setActiveDetail(undefined);
			setMessages([]);
			setHasMoreBefore(false);
			setTransportMode("closed");
			return;
		}

		let cancelled = false;
		setMessages([]);
		setHasMoreBefore(false);
		setActionError(null);
		setActionErrorCode(undefined);

		void hydrateConversation(selectedId, { incremental: false }).then(() => {
			if (cancelled || selectedIdRef.current !== selectedId) return;
			const sub = cloudApi.subscribeEvents(selectedId, {
				sseSupported,
				getAfterEntry: () => syncedAfterEntryRef.current,
				isActiveRun: () => isActiveCloudStatus(detailRef.current?.status),
				onEvent: (frame) => handleSseEvent(selectedId, frame),
				onResync: async (_reason, ctx) => {
					if (cancelled || selectedIdRef.current !== selectedId) return;
					await hydrateConversation(selectedId, {
						incremental: true,
						...(ctx?.gapFromEntry !== undefined ? { gapFromEntry: ctx.gapFromEntry } : {}),
					});
				},
				onModeChange: (mode) => {
					if (!cancelled) setTransportMode(mode);
				},
				onError: (err) => {
					if (!cancelled && err instanceof Error) {
						// Surface terminal auth/server errors quietly without breaking retries.
					}
				},
			});
			subscriptionRef.current = sub;
		});

		return () => {
			cancelled = true;
			subscriptionRef.current?.close();
			subscriptionRef.current = null;
			syncedAfterEntryRef.current = undefined;
			catchUpActiveRef.current = false;
			bufferedLiveEntriesRef.current = [];
			catchUpInFlightRef.current = null;
			catchUpRerunRef.current = { requested: false };
		};
	}, [cloudApi, draftMode, enabled, handleSseEvent, hydrateConversation, selectedId, sseSupported]);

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

	const selectConversation = useCallback(
		(id: string) => {
			setDraftMode(false);
			setSelectedId(id);
			setActionError(null);
			setActionErrorCode(undefined);
			onNavigateCloud?.(id);
		},
		[onNavigateCloud],
	);

	const startNewDraft = useCallback(() => {
		setDraftMode(true);
		setSelectedId(undefined);
		setActiveDetail(undefined);
		setMessages([]);
		setStreaming(EMPTY_CLOUD_STREAMING);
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
				const created = await cloudApi.createConversation(
					{
						...(input.provider ? { provider: input.provider } : {}),
						...(input.model ? { model: input.model } : {}),
						...(input.thinking ? { thinking: input.thinking } : {}),
						...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
						...(input.language ? { language: input.language } : {}),
						...(input.tools ? { tools: input.tools } : {}),
					},
					{ idempotencyKey: generateIdempotencyKey() },
				);
				upsertListSummary(created);
				setActiveDetail(created);
				setDraftMode(false);
				setSelectedId(created.id);
				selectedIdRef.current = created.id;
				onNavigateCloud?.(created.id);

				await cloudApi.sendMessage(created.id, {
					requestId: generateCloudRequestId(),
					message: input.message,
					delivery: "prompt",
					...(input.images && input.images.length > 0 ? { images: input.images } : {}),
				});
				const runningDetail: CloudConversationDetail = { ...created, status: "running", updatedAt: Date.now() };
				setActiveDetail(runningDetail);
				upsertListSummary(runningDetail);
				subscriptionRef.current?.wake("submit");
				return runningDetail;
			} catch (cause) {
				setErrorFromCause(cause);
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
			setSending(true);
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				const res = await cloudApi.sendMessage(id, {
					requestId: generateCloudRequestId(),
					message: input.message,
					...(input.delivery ? { delivery: input.delivery } : {}),
					...(input.images && input.images.length > 0 ? { images: input.images } : {}),
				});
				setActiveDetail((prev) => {
					if (!prev || prev.id !== id) return prev;
					const nextStatus = res.status ?? (isActiveCloudStatus(prev.status) ? prev.status : "running");
					const updated: CloudConversationDetail = { ...prev, status: nextStatus, lastError: null, updatedAt: Date.now() };
					upsertListSummary(updated);
					return updated;
				});
				subscriptionRef.current?.wake("submit");
			} catch (cause) {
				setErrorFromCause(cause);
				throw cause;
			} finally {
				setSending(false);
			}
		},
		[cloudApi, setErrorFromCause, upsertListSummary],
	);

	const patchConversation = useCallback(
		async (id: string, patch: Parameters<CloudApiClient["patchConversation"]>[1]): Promise<CloudConversationDetail> => {
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				const updated = await cloudApi.patchConversation(id, patch);
				upsertListSummary(updated);
				if (updated.archived && !showArchivedRef.current) {
					if (selectedIdRef.current === id) {
						setSelectedId(undefined);
						setDraftMode(true);
						setActiveDetail(undefined);
						onNavigateCloud?.(undefined);
					}
				} else if (selectedIdRef.current === id) {
					setActiveDetail((prev) => ({ ...(prev ?? updated), ...updated }));
				}
				return updated;
			} catch (cause) {
				setErrorFromCause(cause);
				throw cause;
			}
		},
		[cloudApi, onNavigateCloud, setErrorFromCause, upsertListSummary],
	);

	const sendCommand = useCallback(
		async (id: string, command: CloudCommandRequest): Promise<void> => {
			setActionError(null);
			setActionErrorCode(undefined);
			if (command.type === "compact") setCompacting(true);
			try {
				const res = await cloudApi.sendCommand(id, command);
				if (res.status && selectedIdRef.current === id) {
					setActiveDetail((prev) => (prev ? { ...prev, status: res.status! } : prev));
				}
				subscriptionRef.current?.wake(`command:${command.type}`);
				if (command.type !== "compact") {
					await hydrateConversation(id, { incremental: true });
				}
			} catch (cause) {
				if (command.type === "compact") setCompacting(false);
				setErrorFromCause(cause);
				throw cause;
			}
		},
		[cloudApi, hydrateConversation, setErrorFromCause],
	);

	const repairArchive = useCallback(
		async (id: string): Promise<void> => {
			setRepairing(true);
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				const res = await cloudApi.repairArchive(id);
				setActiveDetail((prev) =>
					prev && prev.id === id
						? {
								...prev,
								sessionId: res.sessionId,
								archiveEpoch: res.archiveEpoch,
								repairState: res.repairState,
								archiveState: res.archiveState ?? "pending",
							}
						: prev,
				);
				await queryClient.invalidateQueries({ queryKey: CLOUD_CONVERSATIONS_KEY });
			} catch (cause) {
				setErrorFromCause(cause);
				throw cause;
			} finally {
				setRepairing(false);
			}
		},
		[cloudApi, queryClient, setErrorFromCause],
	);

	const sealConversation = useCallback(
		async (id: string): Promise<void> => {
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
					upsertListSummary(updated);
					return updated;
				});
				setStreaming(EMPTY_CLOUD_STREAMING);
			} catch (cause) {
				setErrorFromCause(cause);
				throw cause;
			} finally {
				setSealing(false);
			}
		},
		[cloudApi, setErrorFromCause, upsertListSummary],
	);

	const exportConversation = useCallback(
		async (id: string): Promise<CloudExportResult> => {
			setExporting(true);
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				const result = await cloudApi.exportConversation(id);
				let known: CloudConversationSummary | undefined =
					detailRef.current?.id === id
						? detailRef.current
						: conversationsRef.current.find((item) => item.id === id);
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
					setActionError(verification.reason);
					setActionErrorCode(result.incomplete ? "export_incomplete" : "export_verification_failed");
				}
				return result;
			} catch (cause) {
				setErrorFromCause(cause);
				throw cause;
			} finally {
				setExporting(false);
			}
		},
		[cloudApi, setErrorFromCause],
	);

	const hasVerifiedExport = useCallback(
		(conv: Pick<CloudConversationSummary, "id" | "lifecycleState" | "sealedEntryId" | "sealedSha256"> | undefined): boolean => {
			if (!conv) return false;
			return matchesVerifiedCloudExport(verifiedExports[conv.id], conv);
		},
		[verifiedExports],
	);

	const deleteConversation = useCallback(
		async (conv: Pick<CloudConversationSummary, "id" | "lifecycleState" | "sealedEntryId" | "sealedSha256">): Promise<void> => {
			setActionError(null);
			setActionErrorCode(undefined);

			const requiresVerifiedReceipt = conv.lifecycleState === "sealed" || drainMode;
			let deleteOptions: { expectedSealedEntryId: number; expectedSealedSha256: string } | undefined;
			if (requiresVerifiedReceipt) {
				if (conv.lifecycleState !== "sealed") {
					const msg = "Seal, export, and verify this conversation's NDJSON checksum before deleting in drain mode.";
					setActionError(msg);
					setActionErrorCode("export_verification_required");
					throw new Error(msg);
				}
				const receipt = verifiedExportsRef.current[conv.id];
				if (!matchesVerifiedCloudExport(receipt, conv)) {
					const msg = "Export and verify this sealed conversation's NDJSON checksum before deleting.";
					setActionError(msg);
					setActionErrorCode("export_verification_required");
					throw new Error(msg);
				}
				deleteOptions = {
					expectedSealedEntryId: receipt.sealedEntryId,
					expectedSealedSha256: receipt.sealedSha256,
				};
			}

			try {
				await cloudApi.deleteConversation(conv.id, deleteOptions);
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
					setDraftMode(true);
					setActiveDetail(undefined);
					setMessages([]);
					setStreaming(EMPTY_CLOUD_STREAMING);
					onNavigateCloud?.(undefined);
				}
			} catch (cause) {
				setErrorFromCause(cause);
				throw cause;
			}
		},
		[cloudApi, drainMode, onNavigateCloud, removeFromList, setErrorFromCause],
	);

	const { hasNextPage, isFetchingNextPage, fetchNextPage } = listQuery;
	const loadMoreConversations = useCallback(async () => {
		if (!hasNextPage || isFetchingNextPage) return;
		await fetchNextPage();
	}, [fetchNextPage, hasNextPage, isFetchingNextPage]);

	const loadEarlierMessages = useCallback(async () => {
		const id = selectedIdRef.current;
		const oldest = messagesRef.current[0]?.id;
		if (!id || oldest === undefined || loadingMore) return;
		setLoadingMore(true);
		try {
			const page = await cloudApi.listMessages(id, { beforeEntry: oldest, limit: CLOUD_MESSAGES_PAGE_LIMIT });
			if (selectedIdRef.current !== id) return;
			setMessages((prev) => mergeCloudMessages(page.items, prev));
			setHasMoreBefore(Boolean(page.hasMoreBefore));
		} catch (cause) {
			setErrorFromCause(cause);
		} finally {
			setLoadingMore(false);
		}
	}, [cloudApi, loadingMore, setErrorFromCause]);

	const refreshList = useCallback(async () => {
		await queryClient.invalidateQueries({ queryKey: CLOUD_CONVERSATIONS_KEY });
	}, [queryClient]);

	const refreshModels = useCallback(async () => {
		await queryClient.invalidateQueries({ queryKey: CLOUD_MODELS_KEY });
	}, [queryClient]);

	const activeSummary = useMemo(
		() => (selectedId ? conversations.find((item) => item.id === selectedId) : undefined),
		[conversations, selectedId],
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
		selectedId,
		draftMode,
		activeSummary,
		activeDetail: activeDetail ?? (activeSummary ? { ...activeSummary } : undefined),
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
		exportNotice,
		verifiedExports,
		hasVerifiedExport,
		selectConversation,
		startNewDraft,
		createAndSend,
		sendMessage,
		patchConversation,
		sendCommand,
		repairArchive,
		sealConversation,
		exportConversation,
		deleteConversation,
		loadEarlierMessages,
		refreshList,
		refreshModels,
		clearError: () => {
			setActionError(null);
			setActionErrorCode(undefined);
		},
		clearExportNotice: () => setExportNotice(null),
	};
}
