import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	BotConversationSummary,
	BotPauseActionResult,
	BotPauseDrainStatus,
	BotResumeActionResult,
	BotWebhookSecretResponse,
	CloudBotWebhookDelivery,
	CreateBotAutomationRequest,
	CreateBotRequest,
	CreateBotWebhookRequest,
	PikaApi,
	UpdateBotAutomationRequest,
	UpdateBotRequest,
	UpdateBotWebhookRequest,
} from "../../lib/api";
import { CloudApiClient, type CloudConversationDetail, type CloudImageAttachment, generateCloudRequestId } from "../../lib/cloud";
import { CLOUD_BOTS_UNAVAILABLE_MESSAGE, formatBotsError, isBotsCloudRequired } from "../../lib/relay";
import type { NodesClient, NodesSnapshot } from "../../nodes/client";
import type { BotNeedRecord, BotNeedResolutionStatus, BotRunRecord, BotRunTriggerKind } from "../../nodes/contract";
import type { BotChatSpawnInput, BotDetailData, BotViewRecord, BotWorkspaceTab } from "../../nodes/workspace/BotsView";
import { resolveBotChatModelSelection } from "../../nodes/workspace/bots/BotChatTab";
import { normalizeBotRecord } from "../../nodes/workspace/bots/types";
import type { ShellDomain } from "../../nodes/workspace/majorMode";
import { type HarnessModelProvider, isThinkingLevel } from "../../nodes/workspace/modelPreferences";
import { errorMessage } from "./store";

const RUN_STATUS_RANK: Readonly<Record<BotRunRecord["status"], number>> = {
	queued: 0,
	running: 1,
	succeeded: 2,
	failed: 2,
	stopped: 2,
};

/**
 * Merges server-authoritative `primary` runs with live node `incoming` runs without letting a
 * stale `"queued"` or `"running"` live record revert a finished run (e.g. failed on node restart).
 */
export function mergeBotRuns(
	primary: readonly BotRunRecord[],
	incoming: readonly BotRunRecord[],
	cap = 100,
): BotRunRecord[] {
	const map = new Map<string, BotRunRecord>();
	for (const item of primary) map.set(item.id, item);
	for (const item of incoming) {
		const existing = map.get(item.id);
		if (!existing) {
			map.set(item.id, item);
			continue;
		}
		const existingRank = RUN_STATUS_RANK[existing.status] ?? 2;
		const incomingRank = RUN_STATUS_RANK[item.status] ?? 2;
		if (incomingRank < existingRank) continue;
		if (incomingRank > existingRank) {
			map.set(item.id, item);
			continue;
		}
		if (existingRank === 2) {
			const existingFinished = typeof existing.finishedAt === "number" && Number.isFinite(existing.finishedAt) ? existing.finishedAt : 0;
			const incomingFinished = typeof item.finishedAt === "number" && Number.isFinite(item.finishedAt) ? item.finishedAt : 0;
			if (incomingFinished > existingFinished) map.set(item.id, item);
			continue;
		}
		map.set(item.id, item);
	}
	return [...map.values()]
		.sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id))
		.slice(0, cap);
}

/**
 * Merges server-authoritative `primary` needs with live node `incoming` needs without letting a
 * stale `"open"` live record revert a `"resolved"` or `"dismissed"` server record.
 */
export function mergeBotNeeds(
	primary: readonly BotNeedRecord[],
	incoming: readonly BotNeedRecord[],
	cap = 200,
): BotNeedRecord[] {
	const map = new Map<string, BotNeedRecord>();
	for (const item of primary) map.set(item.id, item);
	for (const item of incoming) {
		const existing = map.get(item.id);
		if (!existing) {
			map.set(item.id, item);
			continue;
		}
		const existingFinal = existing.status !== "open";
		const incomingFinal = item.status !== "open";
		if (existingFinal && !incomingFinal) {
			continue;
		}
		if (!existingFinal && incomingFinal) {
			map.set(item.id, item);
			continue;
		}
		if (existingFinal && incomingFinal) {
			const existingResolvedMs = typeof existing.resolvedAt === "number" && Number.isFinite(existing.resolvedAt) ? existing.resolvedAt : 0;
			const incomingResolvedMs = typeof item.resolvedAt === "number" && Number.isFinite(item.resolvedAt) ? item.resolvedAt : 0;
			if (incomingResolvedMs > existingResolvedMs) {
				map.set(item.id, item);
			}
			continue;
		}
		map.set(item.id, item);
	}
	return [...map.values()]
		.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
		.slice(0, cap);
}

function toConversationSummary(conv: CloudConversationDetail, botId: string): BotConversationSummary {
	return {
		id: conv.id,
		sessionId: conv.sessionId,
		name: conv.name,
		lifecycleState: conv.lifecycleState,
		status: conv.status,
		projectId: conv.projectId ?? null,
		ownerKind: conv.ownerKind ?? "bot_persistent",
		botId: conv.botId ?? botId,
		createdAt: conv.createdAt,
		updatedAt: conv.updatedAt,
		lastTurnAt: conv.lastTurnAt ?? null,
		lastError: conv.lastError ?? null,
	};
}

function toCloudImages(images: BotChatSpawnInput["images"]): CloudImageAttachment[] {
	if (!images || images.length === 0) return [];
	const out: CloudImageAttachment[] = [];
	for (const img of images) {
		if (img.mimeType === "image/png" || img.mimeType === "image/jpeg" || img.mimeType === "image/webp") {
			out.push({ type: "image", data: img.data, mimeType: img.mimeType });
		}
	}
	return out;
}

export interface UseBotsWorkspaceParams {
	api: PikaApi;
	client: NodesClient | null;
	snapshot: NodesSnapshot;
	domain: ShellDomain;
	/** Authoritative Cloud model providers (`GET /api/v1/cloud/models`) used for Bot chat & schedule runs. */
	cloudProviders?: readonly HarnessModelProvider[];
	/**
	 * Whether `/api/health` advertises `"cloud_bots"`.
	 * When `false` (standalone `pika-server`), skips `/api/v1/bots` calls entirely.
	 * When `undefined` (legacy callers/tests), attempts fetch and latches unavailable on 404 `bots_cloud_required`.
	 */
	cloudBotsAvailable?: boolean;
}

/**
 * Coordinates server-authoritative Cloud Bot v2 HTTP state (`/api/v1/bots/*`) and direct
 * `ConversationDO` chat execution (`/api/v1/cloud/conversations*`).
 */
export function useBotsWorkspace({ api, client: _client, snapshot, domain, cloudProviders, cloudBotsAvailable }: UseBotsWorkspaceParams) {
	const cloudClient = useMemo(() => new CloudApiClient(api), [api]);

	const [bots, setBots] = useState<BotViewRecord[]>([]);
	const [selectedBotId, setSelectedBotId] = useState<string | undefined>(undefined);
	const [selectedConversationId, setSelectedConversationId] = useState<string | undefined>(undefined);
	const [activeTab, setActiveTab] = useState<BotWorkspaceTab>("overview");
	const [detail, setDetail] = useState<BotDetailData | null>(null);
	const [deliveriesByWebhook, setDeliveriesByWebhook] = useState<Map<string, CloudBotWebhookDelivery[]>>(() => new Map());
	const [loadingList, setLoadingList] = useState(false);
	const [loadingDetail, setLoadingDetail] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [latchedUnavailableApi, setLatchedUnavailableApi] = useState<PikaApi | null>(null);
	const latchedUnavailableApiRef = useRef<PikaApi | null>(null);

	useEffect(() => {
		if (cloudBotsAvailable === true && latchedUnavailableApiRef.current !== null) {
			latchedUnavailableApiRef.current = null;
			setLatchedUnavailableApi(null);
		}
	}, [cloudBotsAvailable]);

	const cloudUnavailable = cloudBotsAvailable === false || latchedUnavailableApi === api;
	const cloudUnavailableMessage = cloudUnavailable ? CLOUD_BOTS_UNAVAILABLE_MESSAGE : null;

	const markCloudUnavailable = useCallback(() => {
		latchedUnavailableApiRef.current = api;
		setLatchedUnavailableApi(api);
		setBots([]);
		setSelectedBotId(undefined);
		setSelectedConversationId(undefined);
		setDetail(null);
		setError(null);
		linkedRef.current = undefined;
	}, [api]);

	const botsRef = useRef<BotViewRecord[]>(bots);
	botsRef.current = bots;
	const cloudProvidersRef = useRef<readonly HarnessModelProvider[]>(cloudProviders ?? []);
	cloudProvidersRef.current = cloudProviders ?? [];
	const selectedBotIdRef = useRef<string | undefined>(selectedBotId);
	selectedBotIdRef.current = selectedBotId;
	const detailRef = useRef<BotDetailData | null>(detail);
	detailRef.current = detail;
	const detailSeqRef = useRef(0);
	/** The bot that a link asked for, until the server's list tells whether it still exists. */
	const linkedRef = useRef<string | undefined>(undefined);

	const refreshBots = useCallback(async () => {
		if (cloudBotsAvailable === false || latchedUnavailableApiRef.current === api) {
			setBots([]);
			setSelectedBotId(undefined);
			setDetail(null);
			setLoadingList(false);
			return;
		}
		setLoadingList(true);
		try {
			const res = await api.bots();
			const nextBots = Array.isArray(res?.bots) ? res.bots.map(normalizeBotRecord) : [];
			setBots(nextBots);
			const linked = linkedRef.current;
			if (linked !== undefined && !nextBots.some((b) => b.id === linked)) {
				detailSeqRef.current++;
				setSelectedBotId(undefined);
				setDetail(null);
				setError("This bot was deleted.");
				return;
			}
			linkedRef.current = undefined;
			setSelectedBotId((cur) => {
				if (linked !== undefined) return linked;
				if (cur && nextBots.some((b) => b.id === cur)) return cur;
				return nextBots[0]?.id;
			});
		} catch (failure) {
			if (isBotsCloudRequired(failure)) {
				markCloudUnavailable();
				return;
			}
			setError(formatBotsError(failure, errorMessage));
			if (linkedRef.current !== undefined) setSelectedBotId(linkedRef.current);
		} finally {
			setLoadingList(false);
		}
	}, [api, cloudBotsAvailable, markCloudUnavailable]);

	const selectBot = useCallback((botId: string | undefined) => {
		linkedRef.current = undefined;
		setError(null);
		setSelectedConversationId(undefined);
		setSelectedBotId(botId);
	}, []);

	/** Opens a bot's overview for a link or an alert, after asking whether the bot still exists. */
	const openBot = useCallback(
		(botId: string) => {
			linkedRef.current = botId;
			setError(null);
			setSelectedConversationId(undefined);
			setActiveTab("overview");
			setSelectedBotId((cur) => (cur === botId ? cur : undefined));
			void refreshBots();
		},
		[refreshBots],
	);

	const openBotConversation = useCallback((convId: string) => {
		setSelectedConversationId(convId);
		setActiveTab("chat");
	}, []);

	const refreshBotDetail = useCallback(
		async (botId: string) => {
			if (!botId || cloudBotsAvailable === false || latchedUnavailableApiRef.current === api) {
				setDetail(null);
				return;
			}
			const seq = ++detailSeqRef.current;
			setLoadingDetail(true);
			try {
				const res = await api.bot(botId);
				if (detailSeqRef.current !== seq) return;
				const projectIds = Array.isArray(res.projectIds) ? res.projectIds : (res.bot.projectIds ?? []);
				const normalizedBot = normalizeBotRecord({ ...res.bot, projectIds });
				const rawConversations = Array.isArray(res.conversations) ? res.conversations : [];
				const rawRuns = Array.isArray(res.runs) ? res.runs : [];
				const legacyRuns = rawRuns.filter(
					(item): item is BotRunRecord =>
						Boolean(item) && typeof (item as BotRunRecord).triggerKind === "string" && typeof (item as BotRunRecord).startedAt === "number",
				);
				const automations = Array.isArray(res.automations) ? res.automations : [];
				const webhooks = Array.isArray(res.webhooks) ? res.webhooks : [];
				const needs = Array.isArray(res.needs) ? res.needs : [];
				setDetail({
					bot: normalizedBot,
					projectIds,
					slugs: Array.isArray(res.slugs) ? res.slugs : [],
					automations,
					webhooks,
					conversations: rawConversations,
					runs: legacyRuns,
					needs,
					...(res.pauseStatus !== undefined ? { pauseStatus: res.pauseStatus } : {}),
				});
				setBots((prev) => {
					const idx = prev.findIndex((item) => item.id === normalizedBot.id);
					const openNeedsCount = needs.filter((n) => n.status === "open").length;
					const enriched: BotViewRecord = {
						...normalizedBot,
						openNeedsCount,
						automationsCount: automations.length,
						webhooksCount: webhooks.length,
					};
					return idx < 0 ? [enriched, ...prev] : prev.map((item, i) => (i === idx ? enriched : item));
				});
			} catch (failure) {
				if (detailSeqRef.current !== seq) return;
				if (isBotsCloudRequired(failure)) {
					markCloudUnavailable();
				} else {
					setError(formatBotsError(failure, errorMessage));
				}
			} finally {
				if (detailSeqRef.current === seq) setLoadingDetail(false);
			}
		},
		[api, cloudBotsAvailable, markCloudUnavailable],
	);

	// Initial load and refresh when switching into Bots domain.
	useEffect(() => {
		if (cloudBotsAvailable === false || latchedUnavailableApiRef.current === api) {
			setBots([]);
			setSelectedBotId(undefined);
			setDetail(null);
			setError(null);
			return;
		}
		void refreshBots();
	}, [api, cloudBotsAvailable, refreshBots]);

	const prevDomainRef = useRef<ShellDomain>(domain);
	useEffect(() => {
		const prev = prevDomainRef.current;
		prevDomainRef.current = domain;
		if (domain === "bots" && prev !== "bots") {
			if (cloudBotsAvailable === false || latchedUnavailableApiRef.current === api) return;
			void refreshBots();
			if (selectedBotIdRef.current) void refreshBotDetail(selectedBotIdRef.current);
		}
	}, [api, cloudBotsAvailable, domain, refreshBotDetail, refreshBots]);

	useEffect(() => {
		if (!selectedBotId) {
			setDetail(null);
			setSelectedConversationId(undefined);
			return;
		}
		setDeliveriesByWebhook(new Map());
		setSelectedConversationId(undefined);
		void refreshBotDetail(selectedBotId);
	}, [refreshBotDetail, selectedBotId]);

	// Keep legacy live run/need overlay support when fixtures/nodes provide botRuns/botNeeds.
	const effectiveDetail = useMemo<BotDetailData | null>(() => {
		if (!detail) return null;
		const hostNode = detail.bot.hostNodeId ? snapshot.nodes.find((n) => n.info.id === detail.bot.hostNodeId) : undefined;
		const liveRuns: readonly BotRunRecord[] = hostNode?.botRuns?.get(detail.bot.id) ?? [];
		const liveNeeds: readonly BotNeedRecord[] = hostNode?.botNeeds?.get(detail.bot.id) ?? [];
		if (liveRuns.length === 0 && liveNeeds.length === 0) return detail;
		return {
			...detail,
			runs: liveRuns.length > 0 ? mergeBotRuns(detail.runs, liveRuns, 100) : detail.runs,
			needs: liveNeeds.length > 0 ? mergeBotNeeds(detail.needs, liveNeeds, 200) : detail.needs,
		};
	}, [detail, snapshot.nodes]);

	const totalBotNeeds = useMemo(
		() => bots.reduce((sum, bot) => sum + (bot.openNeedsCount ?? 0), 0),
		[bots],
	);

	// --- Mutations -------------------------------------------------------------------------------------------

	const handleCreateBot = useCallback(
		async (input: CreateBotRequest) => {
			if (cloudBotsAvailable === false || latchedUnavailableApiRef.current === api) {
				throw new Error(CLOUD_BOTS_UNAVAILABLE_MESSAGE);
			}
			setError(null);
			try {
				const created = normalizeBotRecord(await api.createBot(input));
				setBots((prev) => [created, ...prev.filter((b) => b.id !== created.id)]);
				linkedRef.current = undefined;
				setSelectedConversationId(undefined);
				setSelectedBotId(created.id);
				setActiveTab("overview");
				await refreshBotDetail(created.id);
			} catch (failure) {
				if (isBotsCloudRequired(failure)) {
					markCloudUnavailable();
					throw new Error(CLOUD_BOTS_UNAVAILABLE_MESSAGE);
				}
				throw failure;
			}
		},
		[api, cloudBotsAvailable, markCloudUnavailable, refreshBotDetail],
	);

	const handleUpdateBot = useCallback(
		async (botId: string, input: UpdateBotRequest) => {
			setError(null);
			const updated = normalizeBotRecord(await api.updateBot(botId, input));
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, ...updated } : b)));
			setDetail((prev) => (prev && prev.bot.id === botId ? { ...prev, bot: { ...prev.bot, ...updated } } : prev));
			if (input.slug !== undefined) {
				await refreshBotDetail(botId);
			}
		},
		[api, refreshBotDetail],
	);

	const handleDeleteBot = useCallback(
		async (botId: string) => {
			setError(null);
			await api.deleteBot(botId);
			setBots((prev) => {
				const remaining = prev.filter((b) => b.id !== botId);
				if (selectedBotIdRef.current === botId) {
					setSelectedBotId(remaining[0]?.id);
					setSelectedConversationId(undefined);
				}
				return remaining;
			});
			setDetail((prev) => (prev?.bot.id === botId ? null : prev));
		},
		[api],
	);

	const handlePauseBot = useCallback(
		async (botId: string): Promise<BotPauseActionResult> => {
			setError(null);
			const res = await api.pauseBot(botId);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, paused: true, botEpoch: res.botEpoch } : b)));
			setDetail((prev) =>
				prev && prev.bot.id === botId
					? { ...prev, bot: { ...prev.bot, paused: true, botEpoch: res.botEpoch }, pauseStatus: res.drainStatus }
					: prev,
			);
			return res;
		},
		[api],
	);

	const handleResumeBot = useCallback(
		async (botId: string): Promise<BotResumeActionResult> => {
			setError(null);
			const res = await api.resumeBot(botId);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, paused: false, botEpoch: res.botEpoch } : b)));
			setDetail((prev) =>
				prev && prev.bot.id === botId
					? { ...prev, bot: { ...prev.bot, paused: false, botEpoch: res.botEpoch }, pauseStatus: null }
					: prev,
			);
			return res;
		},
		[api],
	);

	const handleRefreshPauseStatus = useCallback(
		async (botId: string): Promise<BotPauseDrainStatus> => {
			const status = await api.botPauseStatus(botId);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, paused: status.paused, botEpoch: status.botEpoch } : b)));
			setDetail((prev) =>
				prev && prev.bot.id === botId
					? { ...prev, bot: { ...prev.bot, paused: status.paused, botEpoch: status.botEpoch }, pauseStatus: status }
					: prev,
			);
			return status;
		},
		[api],
	);

	const handleGrantProject = useCallback(
		async (botId: string, projectId: string) => {
			setError(null);
			const res = await api.grantBotProject(botId, projectId);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, projectIds: res.projectIds } : b)));
			setDetail((prev) =>
				prev && prev.bot.id === botId
					? { ...prev, projectIds: res.projectIds, bot: { ...prev.bot, projectIds: res.projectIds } }
					: prev,
			);
		},
		[api],
	);

	const handleRevokeProject = useCallback(
		async (botId: string, projectId: string) => {
			setError(null);
			const res = await api.revokeBotProject(botId, projectId);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, projectIds: res.projectIds } : b)));
			setDetail((prev) =>
				prev && prev.bot.id === botId
					? { ...prev, projectIds: res.projectIds, bot: { ...prev.bot, projectIds: res.projectIds } }
					: prev,
			);
		},
		[api],
	);

	const handleUndoMemory = useCallback(
		async (botId: string) => {
			setError(null);
			const res = await api.undoBotMemory(botId);
			const patch = res.bot ? normalizeBotRecord(res.bot) : { memoryMd: res.memoryMd, hasUndo: res.hasUndo };
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, ...patch } : b)));
			setDetail((prev) => (prev && prev.bot.id === botId ? { ...prev, bot: { ...prev.bot, ...patch } } : prev));
		},
		[api],
	);

	const handleCreateAutomation = useCallback(
		async (botId: string, input: CreateBotAutomationRequest) => {
			setError(null);
			const created = await api.createBotAutomation(botId, input);
			setDetail((prev) => (prev && prev.bot.id === botId ? { ...prev, automations: [...prev.automations, created] } : prev));
		},
		[api],
	);

	const handleUpdateAutomation = useCallback(
		async (botId: string, autoId: string, input: UpdateBotAutomationRequest) => {
			setError(null);
			const updated = await api.updateBotAutomation(botId, autoId, input);
			setDetail((prev) =>
				prev && prev.bot.id === botId
					? { ...prev, automations: prev.automations.map((a) => (a.id === autoId ? updated : a)) }
					: prev,
			);
		},
		[api],
	);

	const handleDeleteAutomation = useCallback(
		async (botId: string, autoId: string) => {
			setError(null);
			await api.deleteBotAutomation(botId, autoId);
			setDetail((prev) =>
				prev && prev.bot.id === botId ? { ...prev, automations: prev.automations.filter((a) => a.id !== autoId) } : prev,
			);
		},
		[api],
	);

	const handleCreateWebhook = useCallback(
		async (botId: string, input: CreateBotWebhookRequest): Promise<BotWebhookSecretResponse> => {
			setError(null);
			const res = await api.createBotWebhook(botId, input);
			setDetail((prev) => (prev && prev.bot.id === botId ? { ...prev, webhooks: [...prev.webhooks, res.webhook] } : prev));
			return res;
		},
		[api],
	);

	const handleUpdateWebhook = useCallback(
		async (botId: string, hookId: string, input: UpdateBotWebhookRequest) => {
			setError(null);
			const updated = await api.updateBotWebhook(botId, hookId, input);
			setDetail((prev) =>
				prev && prev.bot.id === botId ? { ...prev, webhooks: prev.webhooks.map((w) => (w.id === hookId ? updated : w)) } : prev,
			);
		},
		[api],
	);

	const handleDeleteWebhook = useCallback(
		async (botId: string, hookId: string) => {
			setError(null);
			await api.deleteBotWebhook(botId, hookId);
			setDetail((prev) =>
				prev && prev.bot.id === botId ? { ...prev, webhooks: prev.webhooks.filter((w) => w.id !== hookId) } : prev,
			);
			setDeliveriesByWebhook((prev) => {
				if (!prev.has(hookId)) return prev;
				const next = new Map(prev);
				next.delete(hookId);
				return next;
			});
		},
		[api],
	);

	const handleRotateWebhook = useCallback(
		async (botId: string, hookId: string): Promise<BotWebhookSecretResponse> => {
			setError(null);
			const res = await api.rotateBotWebhook(botId, hookId);
			setDetail((prev) =>
				prev && prev.bot.id === botId ? { ...prev, webhooks: prev.webhooks.map((w) => (w.id === hookId ? res.webhook : w)) } : prev,
			);
			return res;
		},
		[api],
	);

	const handleLoadDeliveries = useCallback(
		async (botId: string, hookId: string): Promise<readonly CloudBotWebhookDelivery[]> => {
			const res = await api.botWebhookDeliveries(botId, hookId);
			setDeliveriesByWebhook((prev) => {
				const next = new Map(prev);
				next.set(hookId, res.deliveries);
				return next;
			});
			return res.deliveries;
		},
		[api],
	);

	const handleResolveNeed = useCallback(
		async (botId: string, needId: string, status: BotNeedResolutionStatus, resolution?: string) => {
			setError(null);
			const existingNeed = detailRef.current?.bot.id === botId ? detailRef.current.needs.find((n) => n.id === needId) : undefined;
			const existingKind = String((existingNeed as { kind?: string } | undefined)?.kind ?? "");
			const trimmedNote = resolution?.trim() || undefined;
			const action =
				status === "dismissed"
					? existingKind === "host_approval"
						? "deny"
						: "dismiss"
					: existingKind === "host_approval" || existingKind === "bot_memory_proposal"
						? "approve"
						: existingKind === "bot_question"
							? "answer"
							: "resolve";
			const res = await api.resolveAttention(needId, {
				action,
				...(action === "deny" && trimmedNote ? { reason: trimmedNote } : {}),
				...(action === "answer" && trimmedNote ? { answer: trimmedNote, resolution: trimmedNote } : {}),
				...(action !== "deny" && action !== "answer" && trimmedNote ? { resolution: trimmedNote } : {}),
			});
			const item = res?.item;
			const nextStatus: BotNeedRecord["status"] =
				item?.state === "open"
					? "open"
					: item?.state === "dismissed" || item?.state === "denied"
						? "dismissed"
						: status;
			const resolved: BotNeedRecord = {
				...(existingNeed ?? {
					id: item?.id ?? needId,
					botId,
					kind: (item?.kind ?? existingKind ?? "proposal") as BotNeedRecord["kind"],
					title: item?.title ?? "",
					body: item?.body ?? "",
					status: nextStatus,
					createdAt: item?.createdAt ?? Date.now(),
				}),
				status: nextStatus,
				resolution: item?.resolution ?? trimmedNote ?? existingNeed?.resolution ?? null,
				resolvedAt: item?.resolvedAt ?? Date.now(),
			};
			setDetail((prev) => {
				if (!prev || prev.bot.id !== botId) return prev;
				const exists = prev.needs.some((n) => n.id === needId);
				const nextNeeds = exists ? prev.needs.map((n) => (n.id === needId ? resolved : n)) : mergeBotNeeds(prev.needs, [resolved], 200);
				const openCount = nextNeeds.filter((n) => n.status === "open").length;
				setBots((list) => list.map((b) => (b.id === botId ? { ...b, openNeedsCount: openCount } : b)));
				return { ...prev, needs: nextNeeds };
			});
		},
		[api],
	);

	// --- Cloud Bot v2 direct ConversationDO execution --------------------------------------------------------

	const handleStartBotConversation = useCallback(
		async (botId: string, input: BotChatSpawnInput): Promise<CloudConversationDetail> => {
			setError(null);
			const targetBot =
				(detailRef.current?.bot.id === botId ? detailRef.current.bot : undefined) ??
				botsRef.current.find((b) => b.id === botId);
			const fallbackModel =
				!input.provider && !input.model
					? resolveBotChatModelSelection(targetBot?.defaultModel, cloudProvidersRef.current, undefined)
					: {};
			const resolvedProvider = input.provider ?? fallbackModel.provider;
			const resolvedModel = input.model ?? fallbackModel.modelId;
			const resolvedThinking =
				input.thinking ?? (isThinkingLevel(targetBot?.defaultThinking) ? targetBot.defaultThinking : undefined);
			const created = await cloudClient.createConversation({
				ownerKind: "bot_persistent",
				botId,
				...(input.projectId ? { projectId: input.projectId } : {}),
				...(input.name ? { name: input.name } : {}),
				...(resolvedProvider ? { provider: resolvedProvider } : {}),
				...(resolvedModel ? { model: resolvedModel } : {}),
				...(resolvedThinking ? { thinking: resolvedThinking } : {}),
				...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
				...(input.language ? { language: input.language } : {}),
			});
			const summary = toConversationSummary(created, botId);
			setDetail((prev) => {
				if (!prev || prev.bot.id !== botId) return prev;
				const nextConvs = [summary, ...(prev.conversations ?? []).filter((c) => c.id !== created.id)];
				return { ...prev, conversations: nextConvs };
			});
			setSelectedConversationId(created.id);
			if (input.message.trim()) {
				const images = toCloudImages(input.images);
				await cloudClient.sendMessage(created.id, {
					requestId: input.messageId || generateCloudRequestId(),
					message: input.message,
					delivery: "prompt",
					...(images.length > 0 ? { images } : {}),
				});
			}
			return created;
		},
		[cloudClient],
	);

	const handleSpawnBotChat = useCallback(
		async (_nodeId: string, botId: string, input: BotChatSpawnInput) => {
			await handleStartBotConversation(botId, input);
		},
		[handleStartBotConversation],
	);

	const handleTriggerRun = useCallback(
		async (
			botId: string,
			input: { automationId?: string; triggerKind?: BotRunTriggerKind; prompt?: string; webhookAgain?: { needId: string; deliveryId: string } },
		) => {
			setError(null);
			const current = detailRef.current;
			const targetBot =
				(current && current.bot.id === botId ? current.bot : undefined) ??
				botsRef.current.find((b) => b.id === botId);
			const auto =
				current && current.bot.id === botId && input.automationId
					? current.automations.find((a) => a.id === input.automationId)
					: undefined;
			const modelDefaults = resolveBotChatModelSelection(targetBot?.defaultModel, cloudProvidersRef.current, undefined);
			const defaultThinking = isThinkingLevel(targetBot?.defaultThinking) ? targetBot.defaultThinking : undefined;
			const prompt = input.prompt?.trim() || auto?.prompt?.trim() || `Run ${auto?.name || input.triggerKind || "scheduled task"}`;
			await handleStartBotConversation(botId, {
				message: prompt,
				...(auto?.name ? { name: auto.name } : {}),
				...(auto?.projectId ? { projectId: auto.projectId } : {}),
				...(modelDefaults.provider ? { provider: modelDefaults.provider } : {}),
				...(modelDefaults.modelId ? { model: modelDefaults.modelId } : {}),
				...(defaultThinking ? { thinking: defaultThinking } : {}),
			});
			setActiveTab("chat");
		},
		[handleStartBotConversation],
	);

	const handleStopRun = useCallback(
		async (botId: string, convId: string) => {
			setError(null);
			await cloudClient.sendCommand(convId, { type: "abort" });
			setDetail((prev) => {
				if (!prev || prev.bot.id !== botId) return prev;
				return {
					...prev,
					conversations: (prev.conversations ?? []).map((c) => (c.id === convId ? { ...c, status: "interrupted" } : c)),
				};
			});
		},
		[cloudClient],
	);

	return {
		bots,
		cloudClient,
		selectedBotId,
		setSelectedBotId: selectBot,
		selectedConversationId,
		setSelectedConversationId,
		openBot,
		openBotConversation,
		activeTab,
		setActiveTab,
		detail: effectiveDetail,
		deliveriesByWebhook,
		totalBotNeeds,
		loadingList,
		loadingDetail,
		cloudUnavailable,
		cloudUnavailableMessage,
		error,
		clearError: () => {
			linkedRef.current = undefined;
			setError(null);
		},
		refreshBots,
		refreshBotDetail,
		handleCreateBot,
		handleUpdateBot,
		handleDeleteBot,
		handlePauseBot,
		handleResumeBot,
		handleRefreshPauseStatus,
		handleGrantProject,
		handleRevokeProject,
		handleUndoMemory,
		handleCreateAutomation,
		handleUpdateAutomation,
		handleDeleteAutomation,
		handleCreateWebhook,
		handleUpdateWebhook,
		handleDeleteWebhook,
		handleRotateWebhook,
		handleLoadDeliveries,
		handleResolveNeed,
		handleStartBotConversation,
		handleTriggerRun,
		handleStopRun,
		handleSpawnBotChat,
	};
}

export type BotsWorkspaceController = ReturnType<typeof useBotsWorkspace>;
