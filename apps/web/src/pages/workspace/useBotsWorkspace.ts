import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotConversationsFeed } from "../../cloud/useBotConversations";
import {
	ApiError,
	type BotConversationSummary,
	type BotItemDetail,
	type BotItemDetailResponse,
	type BotPauseActionResult,
	type BotPauseDrainStatus,
	type BotResumeActionResult,
	type BotWebhookSecretResponse,
	type CloudBotWebhookDelivery,
	type CreateBotAutomationRequest,
	type CreateBotItemRequest,
	type CreateBotRequest,
	type CreateBotWebhookRequest,
	type PikaApi,
	type UpdateBotAutomationRequest,
	type UpdateBotItemRequest,
	type UpdateBotRequest,
	type UpdateBotWebhookRequest,
} from "../../lib/api";
import {
	CloudApiClient,
	type CloudConversationDetail,
	type CloudConversationSummary,
	type CloudImageAttachment,
	generateCloudRequestId,
} from "../../lib/cloud";
import { CLOUD_BOTS_UNAVAILABLE_MESSAGE, formatBotsError, isBotsCloudRequired } from "../../lib/relay";
import type { NodesClient, NodesSnapshot } from "../../nodes/client";
import type { AttentionResolveAction, AttentionResolveRequest, BotNeedRecord, BotRunRecord } from "../../nodes/contract";
import type { UseAttentionResult } from "../../nodes/useAttention";
import type { BotChatSpawnInput, BotDetailData, BotViewRecord } from "../../nodes/workspace/BotsView";
import { resolveBotChatModelSelection } from "../../nodes/workspace/bots/BotChatTab";
import {
	type BotSettingsTarget,
	canRunByHand,
	type NeedResolvePayload,
	resolveHomeConversation,
	selectBotNeeds,
} from "../../nodes/workspace/bots/botActivity";
import { normalizeBotRecord } from "../../nodes/workspace/bots/types";
import type { ShellDomain } from "../../nodes/workspace/majorMode";
import { type HarnessModelProvider, isThinkingLevel } from "../../nodes/workspace/modelPreferences";
import { errorMessage } from "./store";
import { useBotItems } from "./useBotItems";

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
export function mergeBotRuns(primary: readonly BotRunRecord[], incoming: readonly BotRunRecord[], cap = 100): BotRunRecord[] {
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
	return [...map.values()].sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id)).slice(0, cap);
}

/**
 * Merges server-authoritative `primary` needs with live node `incoming` needs without letting a
 * stale `"open"` live record revert a `"resolved"` or `"dismissed"` server record.
 */
export function mergeBotNeeds(primary: readonly BotNeedRecord[], incoming: readonly BotNeedRecord[], cap = 200): BotNeedRecord[] {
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
	return [...map.values()].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).slice(0, cap);
}

/**
 * What the detail of one Bot and the live list know together. The live list has only active conversations, the detail also
 * the finished ones; of one that is in both, the newer copy counts, and the live one when they are equally old.
 */
export function mergeBotConversations(
	detail: readonly BotConversationSummary[],
	live: readonly BotConversationSummary[],
): BotConversationSummary[] {
	const byId = new Map(detail.map((conv) => [conv.id, conv]));
	for (const conv of live) {
		const known = byId.get(conv.id);
		if (!known) byId.set(conv.id, conv);
		else byId.set(conv.id, (conv.updatedAt ?? 0) >= (known.updatedAt ?? 0) ? { ...known, ...conv } : { ...conv, ...known });
	}
	return [...byId.values()];
}

/** What the canvas shows of one Bot. Which chat is home follows from the conversations alone, so it is not kept here. */
type BotSelection = { kind: "home" } | { kind: "conversation"; convId: string } | { kind: "new" };

const HOME: BotSelection = { kind: "home" };

/** The words of the owner go where the action keeps them. */
function resolveRequest(action: AttentionResolveAction, payload: NeedResolvePayload | undefined): AttentionResolveRequest {
	if (payload && typeof payload === "object") {
		return {
			action,
			...(payload.answers ? { answers: [...payload.answers] } : {}),
			from: payload.from,
		};
	}
	const words = payload?.trim();
	if (!words) return { action };
	if (action === "deny") return { action, reason: words };
	if (action === "answer") return { action, answers: [words], from: "bot_home" };
	return { action, resolution: words };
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
	/** The live feed of what waits for the owner. Without it the counts of the server stand. */
	attention?: Pick<UseAttentionResult, "items" | "loading" | "error" | "unsupported" | "refresh" | "resolve">;
	/** The live list of active Bot conversations. Without it only the detail of a Bot tells its conversations. */
	liveConversations?: BotConversationsFeed;
}

/**
 * Coordinates server-authoritative Cloud Bot v2 HTTP state (`/api/v1/bots/*`) and direct
 * `ConversationDO` chat execution (`/api/v1/cloud/conversations*`).
 */
export function useBotsWorkspace({
	api,
	client,
	snapshot,
	domain,
	cloudProviders,
	cloudBotsAvailable,
	attention,
	liveConversations,
}: UseBotsWorkspaceParams) {
	const cloudClient = useMemo(() => new CloudApiClient(api), [api]);

	const [bots, setBots] = useState<BotViewRecord[]>([]);
	const [selectedBotId, setSelectedBotId] = useState<string | undefined>(undefined);
	/** The one owner of what each Bot shows. Only `choose` adds to it. */
	const [selections, setSelections] = useState<Readonly<Record<string, BotSelection>>>({});
	const [settings, setSettings] = useState<{ botId: string; target: BotSettingsTarget } | null>(null);
	const [switcherOpen, setSwitcherOpen] = useState(false);
	const [boardFor, setBoardFor] = useState<string>();
	const [details, setDetails] = useState<Readonly<Record<string, BotDetailData>>>({});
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

	const botItems = useBotItems({
		api,
		client,
		botId: selectedBotId,
		enabled: domain === "bots" && !cloudUnavailable && Boolean(selectedBotId),
	});

	const markCloudUnavailable = useCallback(() => {
		latchedUnavailableApiRef.current = api;
		setLatchedUnavailableApi(api);
		setBots([]);
		setSelectedBotId(undefined);
		setSelections({});
		setBoardFor(undefined);
		setDetails({});
		setError(null);
		linkedRef.current = undefined;
	}, [api]);

	const botsRef = useRef<BotViewRecord[]>(bots);
	botsRef.current = bots;
	const cloudProvidersRef = useRef<readonly HarnessModelProvider[]>(cloudProviders ?? []);
	cloudProvidersRef.current = cloudProviders ?? [];
	const selectedBotIdRef = useRef<string | undefined>(selectedBotId);
	selectedBotIdRef.current = selectedBotId;
	const detailsRef = useRef(details);
	detailsRef.current = details;
	const attentionRef = useRef(attention);
	attentionRef.current = attention;
	const liveRef = useRef(liveConversations);
	liveRef.current = liveConversations;
	/** The newest request for each Bot's detail; an older answer is dropped. */
	const detailSeqRef = useRef(new Map<string, number>());
	/** Counts the choices of the owner in each Bot, so that an answer that comes late can tell that one was made meanwhile. */
	const choicesRef = useRef(new Map<string, number>());
	/** The bot that a link asked for, until the server's list tells whether it still exists. */
	const linkedRef = useRef<string | undefined>(undefined);

	const patchDetail = useCallback(
		(botId: string, change: (prev: BotDetailData) => BotDetailData) =>
			setDetails((prev) => (prev[botId] ? { ...prev, [botId]: change(prev[botId]) } : prev)),
		[],
	);

	const choose = useCallback((botId: string, selection: BotSelection) => {
		choicesRef.current.set(botId, (choicesRef.current.get(botId) ?? 0) + 1);
		setBoardFor(undefined);
		setSelections((prev) => ({ ...prev, [botId]: selection }));
	}, []);

	const refreshBots = useCallback(async () => {
		if (cloudBotsAvailable === false || latchedUnavailableApiRef.current === api) {
			setBots([]);
			setSelectedBotId(undefined);
			setDetails({});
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
				setSelectedBotId(undefined);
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

	/** A Bot opens with what it showed last. Pressed again, it goes to its home chat. */
	const selectBot = useCallback(
		(botId: string | undefined) => {
			linkedRef.current = undefined;
			setError(null);
			setSettings(null);
			setSwitcherOpen(false);
			setBoardFor(undefined);
			if (botId && botId === selectedBotIdRef.current) choose(botId, HOME);
			setSelectedBotId(botId);
		},
		[choose],
	);

	const showLinked = useCallback(
		(botId: string, selection: BotSelection) => {
			linkedRef.current = botId;
			setError(null);
			setSettings(null);
			choose(botId, selection);
			setSelectedBotId((cur) => (cur === botId ? cur : undefined));
			void refreshBots();
		},
		[choose, refreshBots],
	);

	/** Opens a bot's chat for a link or an alert, after asking whether the bot still exists. */
	const openBot = useCallback((botId: string) => showLinked(botId, HOME), [showLinked]);

	/** The same for one conversation of the bot. */
	const openBotConversation = useCallback(
		(botId: string, convId: string) => showLinked(botId, { kind: "conversation", convId }),
		[showLinked],
	);

	/** Shows a conversation of the Bot in the sidebar or the canvas; without one, a new draft. */
	const selectConversation = useCallback(
		(botId: string, convId: string | undefined) => {
			choose(botId, convId ? { kind: "conversation", convId } : { kind: "new" });
			if (selectedBotIdRef.current !== botId) {
				linkedRef.current = undefined;
				setSettings(null);
				setSelectedBotId(botId);
			}
		},
		[choose],
	);

	const openHomeChat = useCallback(
		(botId: string) => {
			choose(botId, HOME);
			if (selectedBotIdRef.current !== botId) {
				linkedRef.current = undefined;
				setSettings(null);
				setSelectedBotId(botId);
			}
		},
		[choose],
	);

	/** Opens the list of all conversations of a Bot, in its bar. */
	const openSwitcher = useCallback((botId: string) => {
		setBoardFor(undefined);
		if (selectedBotIdRef.current !== botId) {
			linkedRef.current = undefined;
			setSettings(null);
			setSelectedBotId(botId);
		}
		setSwitcherOpen(true);
	}, []);

	const setBoardOpen = useCallback((open: boolean) => {
		const id = selectedBotIdRef.current;
		setBoardFor(open && id ? id : undefined);
	}, []);

	const setSettingsTarget = useCallback((target: BotSettingsTarget | null) => {
		const botId = selectedBotIdRef.current;
		setSettings(target && botId ? { botId, target } : null);
	}, []);

	const refreshBotDetail = useCallback(
		async (botId: string) => {
			if (!botId || cloudBotsAvailable === false || latchedUnavailableApiRef.current === api) return;
			const seq = (detailSeqRef.current.get(botId) ?? 0) + 1;
			detailSeqRef.current.set(botId, seq);
			const current = () => detailSeqRef.current.get(botId) === seq;
			const shown = () => selectedBotIdRef.current === botId;
			if (shown()) setLoadingDetail(true);
			try {
				const res = await api.bot(botId);
				if (!current()) return;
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
				setDetails((prev) => ({
					...prev,
					[botId]: {
						bot: normalizedBot,
						projectIds,
						slugs: Array.isArray(res.slugs) ? res.slugs : [],
						automations,
						webhooks,
						conversations: rawConversations,
						runs: legacyRuns,
						needs,
						...(res.pauseStatus !== undefined ? { pauseStatus: res.pauseStatus } : {}),
					},
				}));
				setBots((prev) => {
					const idx = prev.findIndex((item) => item.id === normalizedBot.id);
					// `needs` has at most 100 rows of any state, so only the server's own count of the open ones counts.
					const openNeedsCount = normalizedBot.openNeedsCount ?? prev[idx]?.openNeedsCount;
					const enriched: BotViewRecord = {
						...normalizedBot,
						...(openNeedsCount !== undefined ? { openNeedsCount } : {}),
						automationsCount: automations.length,
						webhooksCount: webhooks.length,
					};
					return idx < 0 ? [...prev, enriched] : prev.map((item, i) => (i === idx ? enriched : item));
				});
			} catch (failure) {
				if (!current()) return;
				if (isBotsCloudRequired(failure)) {
					markCloudUnavailable();
				} else if (shown()) {
					setError(formatBotsError(failure, errorMessage));
				}
			} finally {
				if (current() && shown()) setLoadingDetail(false);
			}
		},
		[api, cloudBotsAvailable, markCloudUnavailable],
	);

	// Initial load and refresh when switching into Bots domain.
	useEffect(() => {
		if (cloudBotsAvailable === false || latchedUnavailableApiRef.current === api) {
			setBots([]);
			setSelectedBotId(undefined);
			setDetails({});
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
		setDeliveriesByWebhook(new Map());
		setLoadingDetail(false);
		if (selectedBotId) void refreshBotDetail(selectedBotId);
	}, [refreshBotDetail, selectedBotId]);

	const detail = selectedBotId ? details[selectedBotId] : undefined;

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

	const conversations = useMemo(
		() =>
			mergeBotConversations(
				Object.entries(details).flatMap(([botId, entry]) =>
					(entry.conversations ?? []).map((conv) => (conv.botId ? conv : { ...conv, botId })),
				),
				liveConversations?.conversations ?? [],
			),
		[details, liveConversations?.conversations],
	);
	const botConversations = useMemo(() => conversations.filter((conv) => conv.botId === selectedBotId), [conversations, selectedBotId]);

	// A conversation that a detail still calls active and the complete live list no longer has was finished, archived or
	// deleted. Only the server knows which, so that Bot is asked again, once for each such change.
	const askedAgainRef = useRef(new Map<string, string>());
	useEffect(() => {
		if (!liveConversations?.complete) return;
		const live = new Set(liveConversations.conversations.map((conv) => conv.id));
		for (const [botId, entry] of Object.entries(details)) {
			const gone = (entry.conversations ?? [])
				.filter((conv) => conv.lifecycleState === "active" && !conv.archived && !live.has(conv.id))
				.map((conv) => conv.id)
				.sort()
				.join(",");
			if (askedAgainRef.current.get(botId) === gone) continue;
			askedAgainRef.current.set(botId, gone);
			if (gone) void refreshBotDetail(botId);
		}
	}, [details, liveConversations, refreshBotDetail]);

	/** The chat behind `Chat` of each Bot. A Bot without one starts it with the first message. */
	const homeConversationIds = useMemo(() => {
		const ids = new Map<string, string>();
		for (const bot of bots) {
			const id = resolveHomeConversation(bot.id, conversations)?.id;
			if (id) ids.set(bot.id, id);
		}
		return ids;
	}, [bots, conversations]);

	const selection = (selectedBotId && selections[selectedBotId]) || HOME;
	const homeConversationId = selectedBotId ? homeConversationIds.get(selectedBotId) : undefined;
	const selectedConversationId =
		selection.kind === "conversation" ? selection.convId : selection.kind === "home" && detail ? homeConversationId : undefined;

	const totalBotNeeds = useMemo(() => bots.reduce((sum, bot) => sum + selectBotNeeds(attention, bot).count, 0), [attention, bots]);

	// --- Mutations -------------------------------------------------------------------------------------------

	const handleCreateBot = useCallback(
		async (input: CreateBotRequest) => {
			if (cloudBotsAvailable === false || latchedUnavailableApiRef.current === api) {
				throw new Error(CLOUD_BOTS_UNAVAILABLE_MESSAGE);
			}
			setError(null);
			try {
				const created = normalizeBotRecord(await api.createBot(input));
				setBots((prev) => [...prev.filter((b) => b.id !== created.id), created]);
				linkedRef.current = undefined;
				setSettings(null);
				choose(created.id, HOME);
				setSelectedBotId(created.id);
				await refreshBotDetail(created.id);
			} catch (failure) {
				if (isBotsCloudRequired(failure)) {
					markCloudUnavailable();
					throw new Error(CLOUD_BOTS_UNAVAILABLE_MESSAGE);
				}
				throw failure;
			}
		},
		[api, choose, cloudBotsAvailable, markCloudUnavailable, refreshBotDetail],
	);

	const handleUpdateBot = useCallback(
		async (botId: string, input: UpdateBotRequest) => {
			setError(null);
			const updated = normalizeBotRecord(await api.updateBot(botId, input));
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, ...updated } : b)));
			patchDetail(botId, (prev) => ({ ...prev, bot: { ...prev.bot, ...updated } }));
			if (input.slug !== undefined) {
				await refreshBotDetail(botId);
			}
		},
		[api, refreshBotDetail, patchDetail],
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
			setDetails(({ [botId]: _gone, ...rest }) => rest);
			setSelections(({ [botId]: _gone, ...rest }) => rest);
		},
		[api],
	);

	const handlePauseBot = useCallback(
		async (botId: string): Promise<BotPauseActionResult> => {
			setError(null);
			const res = await api.pauseBot(botId);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, paused: true, botEpoch: res.botEpoch } : b)));
			patchDetail(botId, (prev) => ({ ...prev, bot: { ...prev.bot, paused: true, botEpoch: res.botEpoch }, pauseStatus: res.drainStatus }));
			return res;
		},
		[api, patchDetail],
	);

	const handleResumeBot = useCallback(
		async (botId: string): Promise<BotResumeActionResult> => {
			setError(null);
			const res = await api.resumeBot(botId);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, paused: false, botEpoch: res.botEpoch } : b)));
			patchDetail(botId, (prev) => ({ ...prev, bot: { ...prev.bot, paused: false, botEpoch: res.botEpoch }, pauseStatus: null }));
			return res;
		},
		[api, patchDetail],
	);

	const handleRefreshPauseStatus = useCallback(
		async (botId: string): Promise<BotPauseDrainStatus> => {
			const status = await api.botPauseStatus(botId);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, paused: status.paused, botEpoch: status.botEpoch } : b)));
			patchDetail(botId, (prev) => ({
				...prev,
				bot: { ...prev.bot, paused: status.paused, botEpoch: status.botEpoch },
				pauseStatus: status,
			}));
			return status;
		},
		[api, patchDetail],
	);

	const handleGrantProject = useCallback(
		async (botId: string, projectId: string) => {
			setError(null);
			const res = await api.grantBotProject(botId, projectId);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, projectIds: res.projectIds } : b)));
			patchDetail(botId, (prev) => ({ ...prev, projectIds: res.projectIds, bot: { ...prev.bot, projectIds: res.projectIds } }));
		},
		[api, patchDetail],
	);

	const handleRevokeProject = useCallback(
		async (botId: string, projectId: string) => {
			setError(null);
			const res = await api.revokeBotProject(botId, projectId);
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, projectIds: res.projectIds } : b)));
			patchDetail(botId, (prev) => ({ ...prev, projectIds: res.projectIds, bot: { ...prev.bot, projectIds: res.projectIds } }));
		},
		[api, patchDetail],
	);

	const handleUndoMemory = useCallback(
		async (botId: string) => {
			setError(null);
			const res = await api.undoBotMemory(botId);
			const patch = res.bot ? normalizeBotRecord(res.bot) : { memoryMd: res.memoryMd, hasUndo: res.hasUndo };
			setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, ...patch } : b)));
			patchDetail(botId, (prev) => ({ ...prev, bot: { ...prev.bot, ...patch } }));
		},
		[api, patchDetail],
	);

	const handleCreateAutomation = useCallback(
		async (botId: string, input: CreateBotAutomationRequest) => {
			setError(null);
			const created = await api.createBotAutomation(botId, input);
			patchDetail(botId, (prev) => ({ ...prev, automations: [...prev.automations, created] }));
		},
		[api, patchDetail],
	);

	const handleUpdateAutomation = useCallback(
		async (botId: string, autoId: string, input: UpdateBotAutomationRequest) => {
			setError(null);
			const updated = await api.updateBotAutomation(botId, autoId, input);
			patchDetail(botId, (prev) => ({ ...prev, automations: prev.automations.map((a) => (a.id === autoId ? updated : a)) }));
		},
		[api, patchDetail],
	);

	const handleDeleteAutomation = useCallback(
		async (botId: string, autoId: string) => {
			setError(null);
			await api.deleteBotAutomation(botId, autoId);
			patchDetail(botId, (prev) => ({ ...prev, automations: prev.automations.filter((a) => a.id !== autoId) }));
		},
		[api, patchDetail],
	);

	const handleCreateWebhook = useCallback(
		async (botId: string, input: CreateBotWebhookRequest): Promise<BotWebhookSecretResponse> => {
			setError(null);
			const res = await api.createBotWebhook(botId, input);
			patchDetail(botId, (prev) => ({ ...prev, webhooks: [...prev.webhooks, res.webhook] }));
			return res;
		},
		[api, patchDetail],
	);

	const handleUpdateWebhook = useCallback(
		async (botId: string, hookId: string, input: UpdateBotWebhookRequest) => {
			setError(null);
			const updated = await api.updateBotWebhook(botId, hookId, input);
			patchDetail(botId, (prev) => ({ ...prev, webhooks: prev.webhooks.map((w) => (w.id === hookId ? updated : w)) }));
		},
		[api, patchDetail],
	);

	const handleDeleteWebhook = useCallback(
		async (botId: string, hookId: string) => {
			setError(null);
			await api.deleteBotWebhook(botId, hookId);
			patchDetail(botId, (prev) => ({ ...prev, webhooks: prev.webhooks.filter((w) => w.id !== hookId) }));
			setDeliveriesByWebhook((prev) => {
				if (!prev.has(hookId)) return prev;
				const next = new Map(prev);
				next.delete(hookId);
				return next;
			});
		},
		[api, patchDetail],
	);

	const handleRotateWebhook = useCallback(
		async (botId: string, hookId: string): Promise<BotWebhookSecretResponse> => {
			setError(null);
			const res = await api.rotateBotWebhook(botId, hookId);
			patchDetail(botId, (prev) => ({ ...prev, webhooks: prev.webhooks.map((w) => (w.id === hookId ? res.webhook : w)) }));
			return res;
		},
		[api, patchDetail],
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
		async (botId: string, itemId: string, action: AttentionResolveAction, payload?: NeedResolvePayload) => {
			setError(null);
			const request = resolveRequest(action, payload);
			const feed = attentionRef.current;
			const known = detailsRef.current[botId]?.needs.find((need) => need.id === itemId);
			const res = feed ? await feed.resolve(itemId, request) : await api.resolveAttention(itemId, request);
			const item = res?.item;
			const state =
				item?.state ?? (action === "dismiss" ? "dismissed" : action === "deny" ? "denied" : action === "approve" ? "approved" : "resolved");
			if (state === "open" || state === "with_bot") return;
			const answersText = item?.answers && item.answers.length > 0 ? item.answers.join(" · ") : undefined;
			// A row of today's server has `state` beside `status`, and both have to say the same.
			const closed = {
				state,
				status: state === "dismissed" || state === "denied" ? ("dismissed" as const) : ("resolved" as const),
				resolution: answersText ?? item?.resolution ?? request.resolution ?? request.reason ?? known?.resolution ?? null,
				...(item?.questions ? { questions: item.questions } : {}),
				...(item?.answers ? { answers: item.answers } : {}),
				...(item?.answeredFrom ? { answeredFrom: item.answeredFrom } : {}),
				...(item?.delivery ? { delivery: item.delivery } : {}),
				...(item?.item ? { item: item.item } : {}),
				resolvedAt: item?.resolvedAt ?? Date.now(),
			};
			patchDetail(botId, (prev) => {
				const exists = prev.needs.some((need) => need.id === itemId);
				const needs = exists
					? prev.needs.map((need) => (need.id === itemId ? { ...need, ...closed } : need))
					: item
						? ([{ ...item, id: item.itemId, ...closed } as unknown as BotNeedRecord, ...prev.needs] as readonly BotNeedRecord[])
						: prev.needs;
				return { ...prev, needs };
			});
			// One item less, whatever part of them this page holds. The next answer of the server brings its own count.
			setBots((list) =>
				list.map((bot) => (bot.id === botId ? { ...bot, openNeedsCount: Math.max(0, (bot.openNeedsCount ?? 0) - 1) } : bot)),
			);
		},
		[api, patchDetail],
	);

	// --- Cloud Bot v2 direct ConversationDO execution --------------------------------------------------------

	/** A conversation that this page created, at once in every list of the Bot. */
	const handleConversationCreated = useCallback(
		(botId: string, conv: CloudConversationSummary) => {
			const created: CloudConversationSummary = { ...conv, botId: conv.botId ?? botId, ownerKind: conv.ownerKind ?? "bot_persistent" };
			patchDetail(botId, (prev) => ({
				...prev,
				conversations: [created, ...(prev.conversations ?? []).filter((item) => item.id !== created.id)],
			}));
			liveRef.current?.add(created);
		},
		[patchDetail],
	);

	/** What an open chat learned of its conversation from its own stream. */
	const handleConversationUpdated = useCallback(
		(botId: string, conv: BotConversationSummary) => {
			patchDetail(botId, (prev) => {
				const known = prev.conversations ?? [];
				// The chat may have found a home chat on the server that no list has yet.
				if (!known.some((item) => item.id === conv.id)) return { ...prev, conversations: [conv, ...known] };
				return { ...prev, conversations: known.map((item) => (item.id === conv.id ? { ...item, ...conv } : item)) };
			});
			liveRef.current?.update(conv);
		},
		[patchDetail],
	);

	const handleStartBotConversation = useCallback(
		async (botId: string, input: BotChatSpawnInput): Promise<CloudConversationDetail> => {
			setError(null);
			const choice = choicesRef.current.get(botId);
			const targetBot = detailsRef.current[botId]?.bot ?? botsRef.current.find((b) => b.id === botId);
			const fallbackModel =
				!input.provider && !input.model ? resolveBotChatModelSelection(targetBot?.defaultModel, cloudProvidersRef.current, undefined) : {};
			const resolvedProvider = input.provider ?? fallbackModel.provider;
			const resolvedModel = input.model ?? fallbackModel.modelId;
			const resolvedThinking = input.thinking ?? (isThinkingLevel(targetBot?.defaultThinking) ? targetBot.defaultThinking : undefined);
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
			handleConversationCreated(botId, created);
			// Whoever went elsewhere in this Bot meanwhile stays there.
			if (choicesRef.current.get(botId) === choice) choose(botId, { kind: "conversation", convId: created.id });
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
		[choose, cloudClient, handleConversationCreated],
	);

	const handleSpawnBotChat = useCallback(
		async (_nodeId: string, botId: string, input: BotChatSpawnInput) => {
			await handleStartBotConversation(botId, input);
		},
		[handleStartBotConversation],
	);

	/**
	 * Runs a schedule now, in a conversation of its own beside the home chat. The server has no route that runs an
	 * automation, so this is a chat of the owner with its prompt, under the rules of a chat. A `look_around` is refused.
	 */
	const handleRunAutomation = useCallback(
		async (botId: string, automationId: string) => {
			setError(null);
			const current = detailsRef.current[botId];
			const auto = current?.automations.find((item) => item.id === automationId);
			if (!auto) throw new Error("This automation no longer exists.");
			if (auto.triggerKind === "look_around") {
				throw new Error("A look around runs only on its schedule. Started by hand, it would not stay read-only.");
			}
			if (!canRunByHand(auto)) throw new Error("This automation cannot be run by hand.");
			const prompt = auto.prompt.trim();
			if (!prompt) throw new Error("This automation has no prompt to run.");
			await handleStartBotConversation(botId, {
				message: prompt,
				name: auto.name,
				...(auto.projectId ? { projectId: auto.projectId } : {}),
			});
		},
		[handleStartBotConversation],
	);

	const handleTriggerRun = useCallback(
		(botId: string, input: { automationId?: string }) => handleRunAutomation(botId, input.automationId ?? ""),
		[handleRunAutomation],
	);

	const handleLoadBotItem = useCallback(async (botId: string, no: number): Promise<BotItemDetailResponse> => {
		return api.botItem(botId, no);
	}, [api]);

	const handleCreateBotItem = useCallback(
		async (botId: string, input: CreateBotItemRequest): Promise<BotItemDetail> => {
			const item = await api.createBotItem(botId, input);
			void botItems.refresh();
			return item;
		},
		[api, botItems.refresh],
	);

	const handleUpdateBotItem = useCallback(
		async (botId: string, no: number, input: UpdateBotItemRequest): Promise<BotItemDetail> => {
			const item = await api.updateBotItem(botId, no, input);
			void botItems.refresh();
			return item;
		},
		[api, botItems.refresh],
	);

	const handleDeleteBotItem = useCallback(
		async (botId: string, no: number): Promise<void> => {
			try {
				await api.deleteBotItem(botId, no);
			} catch (failure) {
				if (!(failure instanceof ApiError && failure.status === 404)) {
					throw failure;
				}
			}
			void botItems.refresh();
		},
		[api, botItems.refresh],
	);

	return {
		bots,
		cloudClient,
		selectedBotId,
		setSelectedBotId: selectBot,
		selectedConversationId,
		/** What an empty chat becomes with its first message: the home chat, or one more. */
		draftIntent: selection.kind === "new" ? ("new" as const) : ("home" as const),
		selectConversation,
		openHomeChat,
		openBot,
		openBotConversation,
		homeConversationIds,
		conversations,
		botConversations,
		switcherOpen,
		setSwitcherOpen,
		openSwitcher,
		boardOpen: Boolean(selectedBotId && boardFor === selectedBotId),
		setBoardOpen,
		settingsTarget: settings && settings.botId === selectedBotId ? settings.target : null,
		setSettingsTarget,
		detail: effectiveDetail,
		botItems,
		deliveriesByWebhook,
		totalBotNeeds,
		loadingList,
		loadingDetail: loadingDetail || Boolean(selectedBotId && !detail && !error),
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
		handleConversationCreated,
		handleConversationUpdated,
		handleTriggerRun,
		handleRunAutomation,
		handleSpawnBotChat,
		handleLoadBotItem,
		handleCreateBotItem,
		handleUpdateBotItem,
		handleDeleteBotItem,
	};
}

export type BotsWorkspaceController = ReturnType<typeof useBotsWorkspace>;
