/**
 * Live list of one Bot's items (`GET /api/v1/bots/:id/items`), kept current by `bot_items_updated` frames and
 * reconnects. Runs at most one request at a time: a frame that arrives mid-flight sets `dirty` and triggers one
 * follow-up read once the in-flight request settles. Responses for another Bot are discarded; failures keep the
 * rows already known.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { BotItemSummary, PikaApi } from "../../lib/api";
import type { NodesClient } from "../../nodes/client";
import { errorMessage } from "./store";

export interface BotItemsFeed {
	botId?: string;
	items: readonly BotItemSummary[];
	closed: readonly BotItemSummary[];
	closedCount: number;
	loading: boolean;
	loaded: boolean;
	error: string | null;
	/** Increments after every successful list read or `bot_items_updated` frame for this Bot. */
	version: number;
	refresh: () => Promise<void>;
}

interface BotItemsState {
	botId?: string;
	items: readonly BotItemSummary[];
	closed: readonly BotItemSummary[];
	closedCount: number;
	loading: boolean;
	loaded: boolean;
	error: string | null;
	version: number;
}

const EMPTY_ITEMS: readonly BotItemSummary[] = [];

function emptyState(botId: string | undefined, loading: boolean): BotItemsState {
	return {
		...(botId ? { botId } : {}),
		items: EMPTY_ITEMS,
		closed: EMPTY_ITEMS,
		closedCount: 0,
		loading,
		loaded: false,
		error: null,
		version: 0,
	};
}

export interface UseBotItemsParams {
	api: PikaApi | null | undefined;
	client: Pick<NodesClient, "getSnapshot" | "subscribe" | "onBotItemsUpdated"> | null | undefined;
	botId: string | undefined;
	enabled?: boolean;
}

export function useBotItems({ api, client, botId, enabled = true }: UseBotItemsParams): BotItemsFeed {
	const active = Boolean(enabled && api && typeof api.botItems === "function" && botId);
	const [state, setState] = useState<BotItemsState>(() => emptyState(botId, active));

	const mountedRef = useRef(true);
	const apiRef = useRef(api);
	apiRef.current = api;
	const botIdRef = useRef(botId);
	botIdRef.current = botId;
	const activeRef = useRef(active);
	activeRef.current = active;

	/** Monotonic token bumped on every `botId`/enable change so answers for another Bot are thrown away. */
	const generationRef = useRef(0);
	const inFlightGenRef = useRef<number | null>(null);
	const inFlightPromiseRef = useRef<Promise<void> | null>(null);
	const dirtyRef = useRef(false);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const startOrMarkDirty = useCallback((gen: number, targetBotId: string): Promise<void> => {
		if (!activeRef.current || !apiRef.current || typeof apiRef.current.botItems !== "function") {
			return Promise.resolve();
		}
		if (gen !== generationRef.current || botIdRef.current !== targetBotId) {
			return Promise.resolve();
		}
		if (inFlightGenRef.current === gen && inFlightPromiseRef.current) {
			dirtyRef.current = true;
			return inFlightPromiseRef.current;
		}

		const run = (async () => {
			inFlightGenRef.current = gen;
			try {
				while (mountedRef.current && gen === generationRef.current && activeRef.current && botIdRef.current === targetBotId) {
					dirtyRef.current = false;
					const currentApi = apiRef.current;
					if (!currentApi || typeof currentApi.botItems !== "function") return;
					try {
						const res = await currentApi.botItems(targetBotId);
						if (!mountedRef.current || gen !== generationRef.current || botIdRef.current !== targetBotId) return;
						setState((prev) => ({
							botId: targetBotId,
							items: Array.isArray(res?.items) ? res.items : EMPTY_ITEMS,
							closed: Array.isArray(res?.closed) ? res.closed : EMPTY_ITEMS,
							closedCount: typeof res?.closedCount === "number" ? res.closedCount : 0,
							loading: false,
							loaded: true,
							error: null,
							version: prev.version + 1,
						}));
					} catch (err) {
						if (!mountedRef.current || gen !== generationRef.current || botIdRef.current !== targetBotId) return;
						setState((prev) => ({
							...prev,
							botId: targetBotId,
							loading: false,
							error: errorMessage(err),
						}));
					}
					if (!dirtyRef.current) break;
				}
			} finally {
				if (inFlightGenRef.current === gen) {
					inFlightGenRef.current = null;
					inFlightPromiseRef.current = null;
				}
			}
		})();
		inFlightPromiseRef.current = run;
		return run;
	}, []);

	useEffect(() => {
		const gen = ++generationRef.current;
		dirtyRef.current = false;
		if (!active || !botId) {
			setState(emptyState(botId, false));
			return;
		}
		setState(emptyState(botId, true));
		void startOrMarkDirty(gen, botId);
	}, [active, api, botId, startOrMarkDirty]);

	useEffect(() => {
		if (!active || !botId || !client) return;
		let connected = client.getSnapshot().status === "open";
		const offUpdated =
			typeof client.onBotItemsUpdated === "function"
				? client.onBotItemsUpdated((event) => {
						if (event.botId !== botIdRef.current) return;
						void startOrMarkDirty(generationRef.current, event.botId);
					})
				: undefined;
		const offSub = client.subscribe?.(() => {
			const nextConnected = client.getSnapshot().status === "open";
			if (nextConnected && !connected && botIdRef.current) {
				void startOrMarkDirty(generationRef.current, botIdRef.current);
			}
			connected = nextConnected;
		});
		return () => {
			offUpdated?.();
			offSub?.();
		};
	}, [active, botId, client, startOrMarkDirty]);

	const refresh = useCallback(async () => {
		const targetBotId = botIdRef.current;
		if (!activeRef.current || !targetBotId) return;
		await startOrMarkDirty(generationRef.current, targetBotId);
	}, [startOrMarkDirty]);

	const current = botId && state.botId === botId ? state : emptyState(botId, active);

	return {
		...current,
		refresh,
	};
}
