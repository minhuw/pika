/** Follows links between documents: opens what a title means, asks when that is not clear, and creates what is missing. */
import { type DocumentMatch, type DocumentsClient, normalizeTitle } from "@pika/documents";
import { useQueryClient } from "@tanstack/react-query";
import { FileQuestion } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { uiIcon } from "../components/icons";
import { Popover, PopoverContent, Pressable, useToast } from "../components/ui";
import { sanitize } from "../nodes/contract";
import { errorText } from "./hooks";
import { type DocumentLinking, libraryChanged, titleOf } from "./library";
import { typeInfo } from "./typeInfo";

/** Enough to choose from. More letters find the rest. */
const FOUND = 20;

type Settle = Parameters<DocumentLinking["follow"]>[2];
interface Choice {
	title: string;
	at: DOMRect;
	matches: readonly DocumentMatch[];
	settle: Settle;
}

export function useDocumentLinking({
	client,
	open,
	folderForNew,
}: {
	client: DocumentsClient;
	/** Undefined where no other document can be opened. There are no links then. */
	open: ((id: string) => void) | undefined;
	/** Where a document that a link creates is filed. */
	folderForNew: () => Promise<string | undefined>;
}): { links: DocumentLinking | undefined; chooser: ReactNode } {
	const queries = useQueryClient();
	const toast = useToast();
	const [choice, setChoice] = useState<Choice>();
	/** The links being followed: a second press must not create a second document. */
	const running = useRef(new Set<string>());
	const latest = useRef(0);
	const now = useRef({ open, folderForNew, toast });
	useEffect(() => {
		now.current = { open, folderForNew, toast };
	});
	// What is answered after the view is gone must not take the owner away from where they are.
	useEffect(
		() => () => {
			latest.current += 1;
		},
		[],
	);

	const canOpen = open !== undefined;
	const links = useMemo<DocumentLinking | undefined>(() => {
		if (!canOpen) return undefined;
		const fail = (words: string) => now.current.toast.show(words, { type: "failed", timeout: 8_000 });
		const create = async (title: string) => {
			// Asked first: where it cannot be told, nothing was created yet.
			const folder = await now.current.folderForNew();
			const created = await client.create({ type: "text", title, idempotencyKey: crypto.randomUUID() });
			if (folder) {
				await client
					.setFolder(created.id, folder)
					.catch((error: unknown) => fail(`"${titleOf(created)}" was created, but not filed in ${folder}: ${errorText(error)}`));
			}
			libraryChanged(queries);
			return created;
		};
		const follow = async (title: string, at: DOMRect, settle: Settle) => {
			const key = normalizeTitle(title);
			if (running.current.has(key)) return;
			running.current.add(key);
			const mine = ++latest.current;
			try {
				const matches = await client.resolveTitle(title);
				if (mine !== latest.current) return;
				if (matches.length > 1) return setChoice({ title, at, matches, settle });
				const target = matches[0] ?? (await create(title));
				settle?.(target);
				if (mine === latest.current) now.current.open?.(target.id);
			} catch (error) {
				fail(`"${sanitize(title)}" could not be opened: ${errorText(error)}`);
			} finally {
				running.current.delete(key);
			}
		};
		return {
			search: async (query) => (await client.list({ ...(query ? { query } : {}), limit: FOUND })).items,
			open: (id) => now.current.open?.(id),
			follow: (title, at, settle) => void follow(title, at, settle),
		};
	}, [client, queries, canOpen]);

	const panel = useRef<HTMLDivElement>(null);
	const choose = (match: DocumentMatch) => {
		setChoice(undefined);
		choice?.settle?.(match);
		now.current.open?.(match.id);
	};
	const chooser = choice && (
		<Popover open onOpenChange={(next) => !next && setChoice(undefined)}>
			<PopoverContent
				anchor={{ getBoundingClientRect: () => choice.at }}
				// Not the first title: it would have the ring of the keyboard after a press.
				initialFocus={panel}
				aria-label={`Documents called ${sanitize(choice.title)}`}
				className="w-[300px] max-w-(--available-width) p-1"
				data-link-chooser=""
			>
				<div ref={panel} tabIndex={-1} className="outline-none">
					<p className="truncate px-2 pt-1 pb-1 text-meta text-subtle">{choice.matches.length} documents have this title</p>
					{choice.matches.map((match) => {
						const Icon = typeInfo(match.type)?.icon ?? FileQuestion;
						const about = [match.folder || "No folder", match.matchedBy === "past_title" && "Renamed since"].filter(Boolean).join(" · ");
						return (
							<Pressable
								key={match.id}
								variant="row"
								onClick={() => choose(match)}
								className="h-11 gap-2 rounded-sm px-2 hover:bg-menu-hi"
								data-link-choice={match.id}
							>
								<Icon {...uiIcon(14)} className="shrink-0 text-muted" />
								<span className="min-w-0 flex-1">
									<span className="block truncate text-ui text-ink">{sanitize(titleOf(match))}</span>
									<span className="block truncate text-meta text-subtle">{sanitize(about)}</span>
								</span>
							</Pressable>
						);
					})}
				</div>
			</PopoverContent>
		</Popover>
	);
	return { links, chooser };
}
