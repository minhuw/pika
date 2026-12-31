/**
 * The active conversations of all Bots, whatever the Conversations sidebar shows. Its `Archived` switch swaps the list of
 * `useCloudConversations`, so what a Bot does now needs an observer of its own.
 *
 * The key starts with `CLOUD_CONVERSATIONS_KEY` and the data has the same shape. The status frames, the invalidation and
 * the deletion of `useCloudConversations` therefore reach this list too, and nothing here subscribes a second time.
 */
import { type InfiniteData, useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import type { BotConversationSummary } from "../lib/api";
import type { CloudApiClient, CloudConversationSummary, CloudConversationsPage } from "../lib/cloud";
import { isBotConversation } from "../nodes/workspace/bots/botActivity";
import { CLOUD_CONVERSATIONS_KEY } from "./useCloudConversations";

export const BOT_CONVERSATIONS_KEY = [...CLOUD_CONVERSATIONS_KEY, "bots"] as const;

const PAGE_LIMIT = 100;
/** The server keeps at most 878 active conversations, and an older one sends those of the owner among them. */
export const MAX_BOT_CONVERSATION_PAGES = 10;

export interface BotConversationsFeed {
	conversations: readonly BotConversationSummary[];
	/** Every active conversation of the Bots is in the list. */
	complete: boolean;
	/** Adds a conversation that this page has just created. */
	add: (conv: CloudConversationSummary) => void;
	/** Takes over what an open chat knows before the next frame tells it. */
	update: (conv: BotConversationSummary) => void;
}

export function useBotConversations({ client, enabled }: { client: CloudApiClient; enabled: boolean }): BotConversationsFeed {
	const queryClient = useQueryClient();
	const { data, isSuccess, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = useInfiniteQuery({
		queryKey: BOT_CONVERSATIONS_KEY,
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) =>
			client.listConversations({
				order: "updated",
				limit: PAGE_LIMIT,
				archived: false,
				includeSealed: true,
				owner: "bot",
				...(pageParam ? { cursor: pageParam } : {}),
			}),
		getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
		enabled,
		staleTime: 15_000,
	});

	const pageCount = data?.pages.length ?? 0;
	useEffect(() => {
		if (!enabled || !hasNextPage || isFetching || isFetchNextPageError || pageCount >= MAX_BOT_CONVERSATION_PAGES) return;
		void fetchNextPage();
	}, [enabled, fetchNextPage, hasNextPage, isFetchNextPageError, isFetching, pageCount]);

	const conversations = useMemo<readonly BotConversationSummary[]>(() => {
		const byId = new Map<string, BotConversationSummary>();
		for (const page of data?.pages ?? []) {
			for (const conv of page.items) {
				if (conv.archived || conv.lifecycleState === "deleting" || !isBotConversation(conv)) continue;
				byId.set(conv.id, conv);
			}
		}
		return [...byId.values()];
	}, [data]);

	const add = useCallback(
		(conv: CloudConversationSummary) =>
			void queryClient.setQueryData<InfiniteData<CloudConversationsPage>>(BOT_CONVERSATIONS_KEY, (prev) => {
				const first = prev?.pages[0];
				// A list that has not loaded stays unloaded, or one row would pass for all of them.
				if (!prev || !first) return prev;
				const others = prev.pages.map((page) => ({ ...page, items: page.items.filter((item) => item.id !== conv.id) }));
				return { ...prev, pages: [{ ...others[0]!, items: [conv, ...others[0]!.items] }, ...others.slice(1)] };
			}),
		[queryClient],
	);

	const update = useCallback(
		(conv: BotConversationSummary) =>
			void queryClient.setQueryData<InfiniteData<CloudConversationsPage>>(BOT_CONVERSATIONS_KEY, (prev) => {
				if (!prev?.pages.some((page) => page.items.some((item) => item.id === conv.id))) return prev;
				return {
					...prev,
					pages: prev.pages.map((page) => ({
						...page,
						items: page.items.map((item) => (item.id === conv.id ? ({ ...item, ...conv } as CloudConversationSummary) : item)),
					})),
				};
			}),
		[queryClient],
	);

	return useMemo(
		() => ({ conversations, complete: isSuccess && !hasNextPage, add, update }),
		[add, conversations, hasNextPage, isSuccess, update],
	);
}
