import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	BotWebhookSecretResponse,
	CreateBotAutomationRequest,
	CreateBotRequest,
	CreateBotWebhookRequest,
	PikaApi,
	UpdateBotAutomationRequest,
	UpdateBotRequest,
	UpdateBotWebhookRequest,
} from "../../lib/api";
import type { NodesClient, NodesSnapshot } from "../../nodes/client";
import type {
	BotNeedRecord,
	BotNeedResolutionStatus,
	BotRecord,
	BotRunRecord,
	BotRunTriggerKind,
	BotWebhookDeliveryRecord,
} from "../../nodes/contract";
import type { BotChatSpawnInput, BotDetailData, BotWorkspaceTab } from "../../nodes/workspace/BotsView";
import type { ShellDomain } from "../../nodes/workspace/majorMode";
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

export interface UseBotsWorkspaceParams {
	api: PikaApi;
	client: NodesClient | null;
	snapshot: NodesSnapshot;
	domain: ShellDomain;
}

/**
 * Coordinates server-authoritative Bots HTTP state (`/api/v1/bots/*`).
 * Node-hosted Bot v1 RPCs/events were deleted in RFC-016 Phase C; Cloud Bot execution UI lands in Track 7B.
 */
export function useBotsWorkspace({ api, client: _client, snapshot, domain }: UseBotsWorkspaceParams) {
	const [bots, setBots] = useState<BotRecord[]>([]);
	const [selectedBotId, setSelectedBotId] = useState<string | undefined>(undefined);
	const [activeTab, setActiveTab] = useState<BotWorkspaceTab>("overview");
	const [detail, setDetail] = useState<BotDetailData | null>(null);
	const [deliveriesByWebhook, setDeliveriesByWebhook] = useState<Map<string, BotWebhookDeliveryRecord[]>>(() => new Map());
	const [loadingList, setLoadingList] = useState(false);
	const [loadingDetail, setLoadingDetail] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const selectedBotIdRef = useRef<string | undefined>(selectedBotId);
	selectedBotIdRef.current = selectedBotId;
	const detailSeqRef = useRef(0);
	/** The bot that a link asked for, until the server's list tells whether it still exists. */
	const linkedRef = useRef<string | undefined>(undefined);

	const refreshBots = useCallback(async () => {
		setLoadingList(true);
		try {
			const res = await api.bots();
			const nextBots = Array.isArray(res?.bots) ? res.bots : [];
			setBots(nextBots);
			const linked = linkedRef.current;
			if (linked !== undefined && !nextBots.some((b) => b.id === linked)) {
				// Not the first of the others instead: the link does not speak of that one.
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
			setError(errorMessage(failure));
			if (linkedRef.current !== undefined) setSelectedBotId(linkedRef.current);
		} finally {
			setLoadingList(false);
		}
	}, [api]);

	const selectBot = useCallback((botId: string | undefined) => {
		linkedRef.current = undefined;
		setError(null);
		setSelectedBotId(botId);
	}, []);

	/** Opens a bot's overview for a link or an alert, after asking whether the bot still exists. */
	const openBot = useCallback(
		(botId: string) => {
			linkedRef.current = botId;
			setError(null);
			setActiveTab("overview");
			setSelectedBotId((cur) => (cur === botId ? cur : undefined));
			void refreshBots();
		},
		[refreshBots],
	);

	const refreshBotDetail = useCallback(
		async (botId: string) => {
			if (!botId) {
				setDetail(null);
				return;
			}
			const seq = ++detailSeqRef.current;
			setLoadingDetail(true);
			try {
				const res = await api.bot(botId);
				if (detailSeqRef.current !== seq) return;
				setDetail({
					bot: res.bot,
					automations: res.automations,
					webhooks: res.webhooks,
					runs: res.runs,
					needs: res.needs,
					...(res.pauseStatus !== undefined ? { pauseStatus: res.pauseStatus } : {}),
				});
				setBots((prev) => {
					const idx = prev.findIndex((item) => item.id === res.bot.id);
					const openNeedsCount = res.needs.filter((n) => n.status === "open").length;
					const enriched: BotRecord = {
						...res.bot,
						openNeedsCount,
						automationsCount: res.automations.length,
						webhooksCount: res.webhooks.length,
					};
					return idx < 0 ? [enriched, ...prev] : prev.map((item, i) => (i === idx ? enriched : item));
				});
			} catch (failure) {
				if (detailSeqRef.current === seq) setError(errorMessage(failure));
			} finally {
				if (detailSeqRef.current === seq) setLoadingDetail(false);
			}
		},
		[api],
	);

	// Initial load and refresh when switching into Bots domain.
	useEffect(() => {
		void refreshBots();
	}, [refreshBots]);

	const prevDomainRef = useRef<ShellDomain>(domain);
	useEffect(() => {
		const prev = prevDomainRef.current;
		prevDomainRef.current = domain;
		if (domain === "bots" && prev !== "bots") {
			void refreshBots();
			if (selectedBotIdRef.current) void refreshBotDetail(selectedBotIdRef.current);
		}
	}, [domain, refreshBotDetail, refreshBots]);

	useEffect(() => {
		if (!selectedBotId) {
			setDetail(null);
			return;
		}
		setDeliveriesByWebhook(new Map());
		void refreshBotDetail(selectedBotId);
	}, [refreshBotDetail, selectedBotId]);

	const hostNodeId = detail?.bot.hostNodeId ?? undefined;
	const hostLinkKind = useMemo(
		() => (hostNodeId ? snapshot.nodes.find((n) => n.info.id === hostNodeId)?.link.kind : undefined),
		[hostNodeId, snapshot.nodes],
	);
	const prevHostLinkRef = useRef<{ nodeId: string | undefined; kind: string | undefined }>({
		nodeId: hostNodeId,
		kind: hostLinkKind,
	});
	useEffect(() => {
		const prev = prevHostLinkRef.current;
		prevHostLinkRef.current = { nodeId: hostNodeId, kind: hostLinkKind };
		if (domain === "bots" && hostNodeId && prev.nodeId === hostNodeId && prev.kind !== "ready" && hostLinkKind === "ready") {
			void refreshBots();
			if (selectedBotIdRef.current) void refreshBotDetail(selectedBotIdRef.current);
		}
	}, [domain, hostNodeId, hostLinkKind, refreshBotDetail, refreshBots]);

	// Overlay live node runs/needs snapshots if present on the selected bot's host node.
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
			setError(null);
			const created = await api.createBot(input);
			setBots((prev) => [created, ...prev.filter((b) => b.id !== created.id)]);
			linkedRef.current = undefined;
			setSelectedBotId(created.id);
			setActiveTab("overview");
			await refreshBotDetail(created.id);
		},
		[api, refreshBotDetail],
	);

	const handleUpdateBot = useCallback(
		async (botId: string, input: UpdateBotRequest) => {
			setError(null);
			const updated = await api.updateBot(botId, input);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, ...updated } : b)));
			setDetail((prev) => (prev && prev.bot.id === botId ? { ...prev, bot: { ...prev.bot, ...updated } } : prev));
		},
		[api],
	);

	const handleDeleteBot = useCallback(
		async (botId: string) => {
			setError(null);
			await api.deleteBot(botId);
			setBots((prev) => {
				const remaining = prev.filter((b) => b.id !== botId);
				if (selectedBotIdRef.current === botId) {
					setSelectedBotId(remaining[0]?.id);
				}
				return remaining;
			});
			setDetail((prev) => (prev?.bot.id === botId ? null : prev));
		},
		[api],
	);

	const handleUndoMemory = useCallback(
		async (botId: string) => {
			setError(null);
			const res = await api.undoBotMemory(botId);
			const patch: Partial<BotRecord> = res.bot ? res.bot : { memoryMd: res.memoryMd, hasUndo: res.hasUndo };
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
		async (botId: string, hookId: string): Promise<readonly BotWebhookDeliveryRecord[]> => {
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
			const resolved = await api.resolveBotNeed(botId, needId, {
				status,
				...(resolution ? { resolution } : {}),
			});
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

	const handleTriggerRun = useCallback(
		async (
			_botId: string,
			_input: { automationId?: string; triggerKind?: BotRunTriggerKind; prompt?: string; webhookAgain?: { needId: string; deliveryId: string } },
		) => {
			throw new Error("Node-hosted Bot v1 runs have been removed; Cloud Bot UI is coming soon.");
		},
		[],
	);

	const handleStopRun = useCallback(
		async (_botId: string, _runId: string) => {
			throw new Error("Node-hosted Bot v1 runs have been removed; Cloud Bot UI is coming soon.");
		},
		[],
	);

	const handleSpawnBotChat = useCallback(
		async (_nodeId: string, _botId: string, _input: BotChatSpawnInput) => {
			throw new Error("Node-hosted Bot v1 chats have been removed; Cloud Bot UI is coming soon.");
		},
		[],
	);

	return {
		bots,
		selectedBotId,
		setSelectedBotId: selectBot,
		openBot,
		activeTab,
		setActiveTab,
		detail: effectiveDetail,
		deliveriesByWebhook,
		totalBotNeeds,
		loadingList,
		loadingDetail,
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
		handleTriggerRun,
		handleStopRun,
		handleSpawnBotChat,
	};
}

export type BotsWorkspaceController = ReturnType<typeof useBotsWorkspace>;
