import type { AgentThinkingLevel, ServiceTier } from "@pika/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "../lib/api";
import {
	CloudApiClient,
	type CloudCommandRequest,
	type CloudConversationDetail,
	type CloudConversationStatus,
	type CloudConversationSummary,
	type CloudConversationTools,
	type CloudDeliveryMode,
	type CloudEventSubscription,
	type CloudExportResult,
	type CloudImageAttachment,
	type CloudMessageEntry,
	type CloudModelsResponse,
	type CloudSseEvent,
	type CloudTransportMode,
	generateCloudRequestId,
	generateIdempotencyKey,
	triggerCloudExportDownload,
} from "../lib/cloud";
import { invalidateHealthOnDegradedStatus } from "../lib/relay";
import type { CloudCapability } from "../lib/types";
import type { NodesClient, NodesSnapshot } from "../nodes/client";

export const CLOUD_CONVERSATIONS_KEY = ["cloud", "conversations"] as const;
export const CLOUD_MODELS_KEY = ["cloud", "models"] as const;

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
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const id = typeof rec.id === "number" ? rec.id : typeof rec.entryNum === "number" ? rec.entryNum : NaN;
	if (!Number.isSafeInteger(id)) return null;
	return {
		id,
		...(typeof rec.entryId === "string" ? { entryId: rec.entryId } : {}),
		type: typeof rec.type === "string" ? rec.type : "message",
		...(rec.timestamp !== undefined ? { timestamp: rec.timestamp as string | number } : {}),
		...(typeof rec.role === "string" ? { role: rec.role } : {}),
		...(rec.message && typeof rec.message === "object" ? { message: rec.message as Record<string, unknown> } : {}),
		...(typeof rec.summary === "string" ? { summary: rec.summary } : {}),
		...(typeof rec.customType === "string" ? { customType: rec.customType } : {}),
		...(rec.content !== undefined ? { content: rec.content } : {}),
	};
}

export interface UseCloudConversationsOptions {
	enabled: boolean;
	capabilities: ReadonlySet<CloudCapability>;
	client: NodesClient | null;
	socketStatus: NodesSnapshot["status"];
	routeConversationId?: string | undefined;
	onNavigateCloud?: (conversationId?: string) => void;
}

export interface CloudConversationsController {
	enabled: boolean;
	capabilities: ReadonlySet<CloudCapability>;
	drainMode: boolean;
	conversations: readonly CloudConversationSummary[];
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
	const { enabled, capabilities, client, socketStatus, routeConversationId, onNavigateCloud } = options;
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

	const drainMode = capabilities.has("drain") && !capabilities.has("messages");

	const listQuery = useQuery({
		queryKey: CLOUD_CONVERSATIONS_KEY,
		queryFn: () => cloudApi.listConversations({ order: "updated", limit: 100 }),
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

	const conversations = useMemo(
		() => sortCloudConversations((listQuery.data?.items ?? []).filter((item) => !item.archived && item.lifecycleState !== "deleting")),
		[listQuery.data?.items],
	);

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

	const subscriptionRef = useRef<CloudEventSubscription | null>(null);
	const messagesRef = useRef<CloudMessageEntry[]>(messages);
	messagesRef.current = messages;
	const detailRef = useRef<CloudConversationDetail | undefined>(activeDetail);
	detailRef.current = activeDetail;
	const selectedIdRef = useRef<string | undefined>(selectedId);
	selectedIdRef.current = selectedId;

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
			queryClient.setQueryData(CLOUD_CONVERSATIONS_KEY, (prev: { items: CloudConversationSummary[]; nextCursor?: string | null } | undefined) => {
				const existing = prev?.items ?? [];
				const idx = existing.findIndex((item) => item.id === updated.id);
				const nextItems = idx >= 0 ? existing.map((item, i) => (i === idx ? { ...item, ...updated } : item)) : [updated, ...existing];
				return { items: nextItems, nextCursor: prev?.nextCursor ?? null };
			});
		},
		[queryClient],
	);

	const removeFromList = useCallback(
		(id: string) => {
			queryClient.setQueryData(CLOUD_CONVERSATIONS_KEY, (prev: { items: CloudConversationSummary[]; nextCursor?: string | null } | undefined) => {
				if (!prev) return prev;
				return { ...prev, items: prev.items.filter((item) => item.id !== id) };
			});
		},
		[queryClient],
	);

	const hydrateConversation = useCallback(
		async (id: string, opts?: { incremental?: boolean }) => {
			if (!opts?.incremental) setLoadingDetail(true);
			try {
				const afterEntry = opts?.incremental ? highestEntryId(messagesRef.current) : undefined;
				const [detail, page] = await Promise.all([
					cloudApi.getConversation(id),
					cloudApi.listMessages(id, afterEntry !== undefined ? { afterEntry, limit: 100 } : { limit: 100 }),
				]);
				if (selectedIdRef.current !== id) return;
				setActiveDetail(detail);
				upsertListSummary(detail);
				setMessages((prev) => (opts?.incremental ? mergeCloudMessages(prev, page.items) : mergeCloudMessages([], page.items)));
				if (!opts?.incremental) {
					setHasMoreBefore(Boolean(page.hasMoreBefore));
				}
				if (!isActiveCloudStatus(detail.status)) {
					setStreaming(EMPTY_CLOUD_STREAMING);
					setCompacting(false);
				}
			} catch (cause) {
				if (selectedIdRef.current === id) setErrorFromCause(cause);
			} finally {
				if (!opts?.incremental && selectedIdRef.current === id) setLoadingDetail(false);
			}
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
				const rawEntries = Array.isArray(payload.entries) ? payload.entries : Array.isArray(payload.messages) ? payload.messages : [];
				const normalized = rawEntries.map(normalizeSseMessageEntry).filter((item): item is CloudMessageEntry => item !== null);
				if (normalized.length > 0) {
					setMessages((prev) => mergeCloudMessages(prev, normalized));
				}
				const liveText = typeof payload.streamingText === "string" ? payload.streamingText : "";
				const liveThinking = typeof payload.streamingThinking === "string" ? payload.streamingThinking : "";
				if (liveText || liveThinking) {
					setStreaming((prev) => ({ ...prev, text: liveText, thinking: liveThinking }));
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
						: payload;
				const subType = typeof sub?.type === "string" ? sub.type : frame.event;
				const delta = typeof sub?.delta === "string" ? sub.delta : typeof payload?.delta === "string" ? payload.delta : "";
				if (delta) {
					if (subType === "thinking_delta") {
						setStreaming((prev) => ({ ...prev, thinking: prev.thinking + delta }));
					} else if (subType === "text_delta" || subType === "delta" || subType === "message_update") {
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
				const isError = Boolean(payload.isError);
				setStreaming((prev) => ({
					...prev,
					activeTools: prev.activeTools.map((t) => (t.id === toolId ? { ...t, status: isError ? "error" : "done" } : t)),
				}));
				return;
			}

			if (frame.event === "entry" || frame.event === "entry_append" || frame.event === "message" || frame.event === "message_end") {
				const entry = normalizeSseMessageEntry(payload?.entry ?? payload);
				if (entry) {
					setMessages((prev) => mergeCloudMessages(prev, [entry]));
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
				void hydrateConversation(id, { incremental: false });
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
				sseSupported: capabilities.has("sse"),
				getAfterEntry: () => highestEntryId(messagesRef.current),
				isActiveRun: () => isActiveCloudStatus(detailRef.current?.status),
				onEvent: (frame) => handleSseEvent(selectedId, frame),
				onResync: async (reason) => {
					if (cancelled || selectedIdRef.current !== selectedId) return;
					await hydrateConversation(selectedId, { incremental: reason !== "resync_required" });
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
		};
	}, [capabilities, cloudApi, draftMode, enabled, handleSseEvent, hydrateConversation, selectedId]);

	// Multi-tab WS `cloud_conv_status` wakeup (RFC-010 §4.3.1–4.3.2).
	useEffect(() => {
		if (!enabled || !client) return;
		return client.onCloudConvStatus((event) => {
			let known = false;
			queryClient.setQueryData(CLOUD_CONVERSATIONS_KEY, (prev: { items: CloudConversationSummary[]; nextCursor?: string | null } | undefined) => {
				if (!prev) return prev;
				const nextItems = prev.items.map((item) => {
					if (item.id !== event.conversationId) return item;
					known = true;
					return {
						...item,
						status: event.status as CloudConversationStatus,
						...(event.archiveState ? { archiveState: event.archiveState as CloudConversationSummary["archiveState"] } : {}),
						...(event.updatedAt !== undefined ? { updatedAt: event.updatedAt } : {}),
					};
				});
				return { ...prev, items: nextItems };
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
				if (updated.archived) {
					removeFromList(id);
					if (selectedIdRef.current === id) {
						setSelectedId(undefined);
						setDraftMode(true);
						setActiveDetail(undefined);
						onNavigateCloud?.(undefined);
					}
				} else {
					upsertListSummary(updated);
					if (selectedIdRef.current === id) setActiveDetail((prev) => ({ ...(prev ?? updated), ...updated }));
				}
				return updated;
			} catch (cause) {
				setErrorFromCause(cause);
				throw cause;
			}
		},
		[cloudApi, onNavigateCloud, removeFromList, setErrorFromCause, upsertListSummary],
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
				triggerCloudExportDownload(id, result);
				setExportNotice({
					conversationId: id,
					count: result.count,
					sealedEntryId: result.sealedEntryId,
					sha256: result.sha256,
					incomplete: result.incomplete,
				});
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

	const deleteConversation = useCallback(
		async (conv: Pick<CloudConversationSummary, "id" | "lifecycleState" | "sealedEntryId" | "sealedSha256">): Promise<void> => {
			setActionError(null);
			setActionErrorCode(undefined);
			try {
				await cloudApi.deleteConversation(
					conv.id,
					conv.lifecycleState === "sealed" && conv.sealedEntryId != null && conv.sealedSha256
						? { expectedSealedEntryId: conv.sealedEntryId, expectedSealedSha256: conv.sealedSha256 }
						: undefined,
				);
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
		[cloudApi, onNavigateCloud, removeFromList, setErrorFromCause],
	);

	const loadEarlierMessages = useCallback(async () => {
		const id = selectedIdRef.current;
		const oldest = messagesRef.current[0]?.id;
		if (!id || oldest === undefined || loadingMore) return;
		setLoadingMore(true);
		try {
			const page = await cloudApi.listMessages(id, { beforeEntry: oldest, limit: 100 });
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
		drainMode,
		conversations,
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
