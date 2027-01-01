/** Asks the server for documents by title while somebody types. Apart from the document engine, for the quick search. */
import type { DocumentSummary } from "@pika/documents";
import { useEffect, useRef, useState } from "react";

const DELAY_MS = 150;

export interface TitleSearch {
	/** What fits the present words. While the server has not answered for them, those of the last answer that still do. */
	items: readonly DocumentSummary[];
	isPending: boolean;
	/** Why the last search failed. It stays until the next one has answered, so that it does not come and go with every letter. */
	error?: string;
}
interface Answer {
	query: string;
	items: readonly DocumentSummary[];
	error?: string;
}

/** `query` undefined asks nothing. An answer that comes after other words were typed is dropped. */
export function useTitleSearch(
	search: ((query: string) => Promise<readonly DocumentSummary[]>) | undefined,
	query: string | undefined,
): TitleSearch {
	const [answer, setAnswer] = useState<Answer>();
	const latest = useRef(0);
	useEffect(() => {
		if (!search || query === undefined) {
			// The next time somebody searches, an old failure says nothing.
			setAnswer((last) => (last?.error === undefined ? last : undefined));
			return;
		}
		const mine = ++latest.current;
		const take = (next: Omit<Answer, "query">) => {
			if (mine === latest.current) setAnswer({ query, ...next });
		};
		const timer = setTimeout(
			() =>
				void search(query).then(
					(items) => take({ items }),
					(error: unknown) => take({ items: [], error: error instanceof Error ? error.message : String(error) }),
				),
			query ? DELAY_MS : 0,
		);
		return () => {
			latest.current += 1;
			clearTimeout(timer);
		};
	}, [search, query]);
	if (!search || query === undefined) return { items: [], isPending: false };
	const failed = answer?.error !== undefined && { error: answer.error };
	if (answer?.query === query) return { items: answer.items, isPending: false, ...failed };
	const words = query.toLowerCase();
	return { items: (answer?.items ?? []).filter(({ title }) => title.toLowerCase().includes(words)), isPending: true, ...failed };
}
