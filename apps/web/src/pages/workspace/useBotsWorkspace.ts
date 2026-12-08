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

function mergeByIdDesc<T extends { id: string }>(
	primary: readonly T[],
	incoming: readonly T[],
	timeOf: (item: T) => string,
	cap: number,
): T[] {
	const map = new Map<string, T>();
	for (const item of primary) map.set(item.id, item);
	for (const item of incoming) map.set(item.id, item);
	return [...map.values()]
		.sort((a, b) => Date.parse(timeOf(b)) - Date.parse(timeOf(a)) || b.id.localeCompare(a.id))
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
			const existingResolvedMs = existing.resolvedAt ? Date.parse(existing.resolvedAt) : 0;
			const incomingResolvedMs = item.resolvedAt ? Date.parse(item.resolvedAt) : 0;
			if (Number.isFinite(incomingResolvedMs) && incomingResolvedMs > (Number.isFinite(existingResolvedMs) ? existingResolvedMs : 0)) {
				map.set(item.id, item);
			}
			continue;
		}
		map.set(item.id, item);
	}
	return [...map.values()]
		.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id))
		.slice(0, cap);
}

export interface UseBotsWorkspaceParams {
	api: PikaApi;
	client: NodesClient | null;
	snapshot: NodesSnapshot;
	domain: ShellDomain;
	botsFeatureEnabled: boolean;
}

/**
 * Coordinates server-authoritative Bots HTTP state (`/api/v1/bots/*`) with live node E2E events
 * (`bot.updated`, `bot.run.updated`, `bot.need.updated`) and node RPC actions (`bot.chat.spawn`,
 * `bot.run.trigger`, `bot.run.stop`).
 */
export function useBotsWorkspace({ api, client, snapshot, domain, botsFeatureEnabled }: UseBotsWorkspaceParams) {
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

	const refreshBots = useCallback(async () => {
		if (!botsFeatureEnabled) {
			setBots([]);
			setDetail(null);
			return;
		}
		setLoadingList(true);
		try {
			const res = await api.bots();
			setBots(res.bots);
			setSelectedBotId((cur) => {
				if (cur && res.bots.some((b) => b.id === cur)) return cur;
				return res.bots[0]?.id;
			});
		} catch (failure) {
			setError(errorMessage(failure));
		} finally {
			setLoadingList(false);
		}
	}, [api, botsFeatureEnabled]);

	const refreshBotDetail = useCallback(
		async (botId: string) => {
			if (!botsFeatureEnabled || !botId) {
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
		[api, botsFeatureEnabled],
	);

	// Initial load whenever feature flag turns on, and refresh when switching into Bots domain.
	useEffect(() => {
		if (!botsFeatureEnabled) {
			setBots([]);
			setDetail(null);
			setSelectedBotId(undefined);
			return;
		}
		void refreshBots();
	}, [botsFeatureEnabled, refreshBots]);

	const prevDomainRef = useRef<ShellDomain>(domain);
	useEffect(() => {
		const prev = prevDomainRef.current;
		prevDomainRef.current = domain;
		if (domain === "bots" && prev !== "bots" && botsFeatureEnabled) {
			void refreshBots();
			if (selectedBotIdRef.current) void refreshBotDetail(selectedBotIdRef.current);
		}
	}, [botsFeatureEnabled, domain, refreshBotDetail, refreshBots]);

	useEffect(() => {
		if (!botsFeatureEnabled || !selectedBotId) {
			setDetail(null);
			return;
		}
		setDeliveriesByWebhook(new Map());
		void refreshBotDetail(selectedBotId);
	}, [botsFeatureEnabled, refreshBotDetail, selectedBotId]);

	// Subscribe to live node bot events (`bot.updated`, `bot.run.updated`, `bot.need.updated`).
	useEffect(() => {
		if (!client || !botsFeatureEnabled) return;
		return client.onEvent((_nodeId, event) => {
			if (event.type === "bot.updated") {
				const incoming = event.bot;
				setBots((prev) => {
					const idx = prev.findIndex((item) => item.id === incoming.id);
					if (idx < 0) return prev;
					const existing = prev[idx]!;
					return prev.map((item, i) =>
						i === idx
							? {
									...existing,
									...incoming,
									openNeedsCount: incoming.openNeedsCount ?? existing.openNeedsCount,
								}
							: item,
					);
				});
				setDetail((prev) => (prev && prev.bot.id === incoming.id ? { ...prev, bot: { ...prev.bot, ...incoming } } : prev));
			} else if (event.type === "bot.run.updated") {
				const run = event.run;
				setDetail((prev) => {
					if (!prev || prev.bot.id !== run.botId) return prev;
					return { ...prev, runs: mergeByIdDesc(prev.runs, [run], (item) => item.startedAt, 100) };
				});
			} else if (event.type === "bot.need.updated") {
				const need = event.need;
				setDetail((prev) => {
					if (!prev || prev.bot.id !== need.botId) return prev;
					const nextNeeds = mergeBotNeeds(prev.needs, [need], 200);
					const openCount = nextNeeds.filter((item) => item.status === "open").length;
					setBots((list) => list.map((b) => (b.id === need.botId ? { ...b, openNeedsCount: openCount } : b)));
					return { ...prev, needs: nextNeeds };
				});
				if (selectedBotIdRef.current !== need.botId) {
					void refreshBots();
				}
			}
		});
	}, [botsFeatureEnabled, client, refreshBots]);

	// Overlay live node runs/needs snapshots if present on the selected bot's host node.
	const effectiveDetail = useMemo<BotDetailData | null>(() => {
		if (!detail) return null;
		const hostNode = detail.bot.hostNodeId ? snapshot.nodes.find((n) => n.info.id === detail.bot.hostNodeId) : undefined;
		const liveRuns: readonly BotRunRecord[] = hostNode?.botRuns?.get(detail.bot.id) ?? [];
		const liveNeeds: readonly BotNeedRecord[] = hostNode?.botNeeds?.get(detail.bot.id) ?? [];
		if (liveRuns.length === 0 && liveNeeds.length === 0) return detail;
		return {
			...detail,
			runs: liveRuns.length > 0 ? mergeByIdDesc(detail.runs, liveRuns, (item) => item.startedAt, 100) : detail.runs,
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

	const handleMoveBot = useCallback(
		async (botId: string, hostNodeId: string | null) => {
			setError(null);
			const moved = await api.moveBot(botId, hostNodeId);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, ...moved } : b)));
			setDetail((prev) => (prev && prev.bot.id === botId ? { ...prev, bot: { ...prev.bot, ...moved } } : prev));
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
			const hostNodeId =
				(detail?.bot.id === botId ? detail.bot.hostNodeId : bots.find((b) => b.id === botId)?.hostNodeId) ??
				resolved.hostNodeId;
			client?.syncBotNeed(hostNodeId, resolved);
			setDetail((prev) => {
				if (!prev || prev.bot.id !== botId) return prev;
				const exists = prev.needs.some((n) => n.id === needId);
				const nextNeeds = exists ? prev.needs.map((n) => (n.id === needId ? resolved : n)) : mergeBotNeeds(prev.needs, [resolved], 200);
				const openCount = nextNeeds.filter((n) => n.status === "open").length;
				setBots((list) => list.map((b) => (b.id === botId ? { ...b, openNeedsCount: openCount } : b)));
				return { ...prev, needs: nextNeeds };
			});
		},
		[api, bots, client, detail?.bot.hostNodeId, detail?.bot.id],
	);

	const handleTriggerRun = useCallback(
		async (botId: string, input: { automationId?: string; triggerKind?: BotRunTriggerKind; prompt?: string }) => {
			setError(null);
			const targetBot = detail?.bot.id === botId ? detail.bot : bots.find((b) => b.id === botId);
			const hostNodeId = targetBot?.hostNodeId;
			if (!client || !hostNodeId) throw new Error("Assign this bot to an online host machine first.");
			const run = await client.triggerBotRun(hostNodeId, {
				botId,
				...(input.automationId ? { automationId: input.automationId } : {}),
				...(input.triggerKind ? { triggerKind: input.triggerKind } : {}),
				...(input.prompt ? { prompt: input.prompt } : {}),
			});
			setDetail((prev) =>
				prev && prev.bot.id === botId ? { ...prev, runs: mergeByIdDesc(prev.runs, [run], (item) => item.startedAt, 100) } : prev,
			);
		},
		[bots, client, detail?.bot],
	);

	const handleStopRun = useCallback(
		async (botId: string, runId: string) => {
			setError(null);
			const targetBot = detail?.bot.id === botId ? detail.bot : bots.find((b) => b.id === botId);
			const hostNodeId = targetBot?.hostNodeId;
			if (!client || !hostNodeId) throw new Error("Host machine is not connected.");
			await client.stopBotRun(hostNodeId, botId, runId);
			setDetail((prev) =>
				prev && prev.bot.id === botId
					? { ...prev, runs: prev.runs.map((r) => (r.id === runId ? { ...r, status: "stopped" } : r)) }
					: prev,
			);
		},
		[bots, client, detail?.bot],
	);

	const handleSpawnBotChat = useCallback(
		async (nodeId: string, botId: string, input: BotChatSpawnInput) => {
			if (!client) throw new Error("Workspace is not connected.");
			setError(null);
			const res = await client.spawnBotChatDetailed(nodeId, {
				botId,
				message: input.message,
				...(input.images && input.images.length > 0 ? { images: input.images } : {}),
				...(input.provider ? { provider: input.provider } : {}),
				...(input.model ? { model: input.model } : {}),
				...(input.thinking ? { thinking: input.thinking } : {}),
				...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
			});
			if (!res.attached) {
				await client.attachAgent(nodeId, res.agent.agentId).catch(() => {});
			}
		},
		[client],
	);

	return {
		bots,
		selectedBotId,
		setSelectedBotId,
		activeTab,
		setActiveTab,
		detail: effectiveDetail,
		deliveriesByWebhook,
		totalBotNeeds,
		loadingList,
		loadingDetail,
		error,
		clearError: () => setError(null),
		refreshBots,
		refreshBotDetail,
		handleCreateBot,
		handleUpdateBot,
		handleDeleteBot,
		handleMoveBot,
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
