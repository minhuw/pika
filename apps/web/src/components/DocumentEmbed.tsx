/**
 * Documents in a message: a card, a link in a sentence, a row of the members rail, and a chip of the composer. The
 * message holds only the id. What is shown comes from the document (`lib/documentFacts.ts`).
 */
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, CloudOff, FileQuestion, FileText, type LucideIcon, Plus, RotateCw, Trash2, X } from "lucide-react";
import {
	createContext,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { typeInfo } from "../documents/typeInfo";
import { useApi } from "../lib/api";
import { isComposing } from "../lib/composition";
import {
	type DocumentBody,
	type DocumentFacts,
	loadDocuments,
	type SummaryFacts,
	useDocumentAnswers,
	useDocumentBody,
	useDocumentFacts,
} from "../lib/documentFacts";
import { DOCUMENT_WORD, splitMessage } from "../lib/documentRefs";
import { useFailure, useNow } from "../lib/hooks";
import { sanitize } from "../nodes/contract";
import { uiIcon } from "./icons";
import { Markdown, MarkdownDocumentLinkContext } from "./Markdown";
import { Button, cn, IconButton, Input, Popover, PopoverContent, PopoverTrigger, Pressable, Skeleton, StatusDot, StatusLabel } from "./ui";

export interface DocumentPlaces {
	/** `serverAddress(api.url(""))` */
	server: string;
	/** The document that is open beside the room. */
	openId?: string;
	/** Closes it when it is open. */
	open: (id: string) => void;
	openFull: (id: string) => void;
	showTrash?: () => void;
}

/** Undefined: documents are off, and text stays as it was written. */
export const DocumentPlacesContext = createContext<DocumentPlaces | undefined>(undefined);

const titleOf = ({ title }: Pick<SummaryFacts, "title">): string => sanitize(title).trim() || "Untitled";
const iconOf = (type: string | undefined): LucideIcon => (type === undefined ? FileText : (typeInfo(type)?.icon ?? FileQuestion));

const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
function editedAt(at: number, now: number): string {
	const minutes = Math.floor((now - at) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	return days === 1 ? "yesterday" : days < 7 ? `${days}d ago` : DAY.format(at);
}

function factsLine({ type, updatedAt, lastEditor }: SummaryFacts, now: number): string {
	const editor = lastEditor && (lastEditor.kind === "owner" ? "you" : sanitize(lastEditor.agent.name).trim() || "an agent");
	const edited = `Edited ${editedAt(updatedAt, now)}${editor ? ` by ${editor}` : ""}`;
	return [typeInfo(type)?.label, edited].filter(Boolean).join(" · ");
}

const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;

/** Command or Control opens the whole view, as a click on the arrow does. */
const openWith =
	(places: DocumentPlaces, id: string) =>
	(event: ReactMouseEvent): void =>
		event.metaKey || event.ctrlKey ? places.openFull(id) : places.open(id);

// --- Card ------------------------------------------------------------------------------------------------------------

const CARD_WIDTH = "w-full max-w-[520px]";
const QUIET_CARD = `flex h-12 items-center gap-2.5 rounded-sm border border-line px-3 text-ui text-muted ${CARD_WIDTH}`;

function QuietCard({ id, state, icon: Glyph, children, action }: QuietCardProps) {
	return (
		<div className={QUIET_CARD} data-document-embed={id} data-document-state={state}>
			<span className="flex size-7 shrink-0 items-center justify-center text-subtle">
				<Glyph {...uiIcon()} />
			</span>
			<span className="min-w-0 flex-1 truncate">{children}</span>
			{action}
		</div>
	);
}
interface QuietCardProps {
	id: string;
	state: DocumentFacts["state"];
	icon: LucideIcon;
	children: ReactNode;
	action?: ReactNode;
}

const WaitingCard = ({ id }: { id: string }) => (
	<div className={QUIET_CARD} aria-busy="true" data-document-embed={id} data-document-state="loading">
		<Skeleton className="size-7 shrink-0 rounded-xs" />
		<span className="flex flex-1 flex-col gap-1.5">
			<Skeleton className="h-2.5 w-44 max-w-full" />
			<Skeleton className="h-2.5 w-28 max-w-full" />
		</span>
		<span className="sr-only">Loading a document</span>
	</div>
);

/** Shown as a picture, so that nothing in it runs or can be pressed. */
function DiagramPicture({ svg }: { svg: Blob }) {
	const [url, setUrl] = useState<string>();
	const [broken, setBroken] = useState(false);
	useEffect(() => {
		const made = URL.createObjectURL(svg);
		setUrl(made);
		setBroken(false);
		return () => URL.revokeObjectURL(made);
	}, [svg]);
	if (broken) return null;
	return (
		<span className="mt-2 flex h-[120px] items-center justify-center overflow-hidden rounded-xs bg-page p-2" data-document-picture="">
			{url && <img src={url} alt="" draggable={false} className="h-full w-full object-contain" onError={() => setBroken(true)} />}
		</span>
	);
}

function ReadyCard({ summary, fromDevice, places }: { summary: SummaryFacts; fromDevice: boolean; places: DocumentPlaces }) {
	const { id } = summary;
	const now = useNow(true, 60_000);
	const body: DocumentBody | undefined = useDocumentBody(summary, fromDevice);
	// Drawn once, with all its parts, so that the messages below move once.
	if (!body) return <WaitingCard id={id} />;
	const Glyph = iconOf(summary.type);
	const title = titleOf(summary);
	const isOpen = places.openId === id;
	const proposals = summary.openProposals ?? 0;
	// Makes room for the arrow, which stands there only then.
	const giveWay = "shrink-0 group-focus-within/doc:mr-7 group-hover/doc:mr-7 max-sm:mr-0!";
	return (
		<div className={cn("group/doc relative", CARD_WIDTH)} data-document-embed={id} data-document-state="ready">
			<Pressable
				variant="stack"
				aria-pressed={isOpen}
				onClick={openWith(places, id)}
				className={cn("surface-card px-3 py-2.5 whitespace-normal", isOpen ? "bg-soft" : "group-hover/doc:border-line-strong")}
				data-open-document-card={id}
			>
				<span className="flex min-w-0 items-center gap-2.5">
					<span className="flex size-7 shrink-0 items-center justify-center rounded-xs bg-soft text-muted">
						<Glyph {...uiIcon()} />
					</span>
					<span className="flex min-w-0 flex-1 flex-col">
						<span className="truncate text-ui font-medium text-ink" title={title}>
							{title}
						</span>
						<span className="truncate text-meta leading-4 text-subtle">{factsLine(summary, now)}</span>
					</span>
					{isOpen ? null : proposals > 0 ? (
						<StatusLabel tone="yellow" className={cn(giveWay, "tnum")}>
							{count(proposals, "proposal")}
						</StatusLabel>
					) : summary.openThreads > 0 ? (
						<span className={cn(giveWay, "text-meta text-muted tnum")}>{count(summary.openThreads, "open comment")}</span>
					) : null}
				</span>
				{body.kind === "text" && (
					<span className="mt-1.5 line-clamp-2 pl-[38px] text-meta break-words text-muted" data-document-excerpt="">
						{sanitize(body.excerpt)}
					</span>
				)}
				{body.kind === "picture" && <DiagramPicture svg={body.svg} />}
			</Pressable>
			<IconButton
				size="icon-xs"
				label={`Open ${title} in Documents`}
				className="absolute top-[17px] right-2 opacity-0 group-hover/doc:opacity-100 focus-visible:opacity-100 max-sm:hidden"
				onClick={() => places.openFull(id)}
				data-open-document-full={id}
			>
				<ArrowUpRight {...uiIcon(14)} />
			</IconButton>
		</div>
	);
}

function DocumentCard({ id, places }: { id: string; places: DocumentPlaces }) {
	const facts = useDocumentFacts(id);
	switch (facts.state) {
		case "loading":
			return <WaitingCard id={id} />;
		case "ready":
			return <ReadyCard summary={facts.summary} fromDevice={facts.fromDevice === true} places={places} />;
		case "trash":
			return (
				<QuietCard
					id={id}
					state="trash"
					icon={Trash2}
					action={
						facts.canShow &&
						places.showTrash && (
							<Button type="button" variant="ghost" size="xs" className="max-sm:h-11" onClick={places.showTrash} data-show-in-trash="">
								Show in Trash
							</Button>
						)
					}
				>
					This document is in Trash.
				</QuietCard>
			);
		case "missing":
			return (
				<QuietCard id={id} state="missing" icon={FileQuestion}>
					This document is not available.
				</QuietCard>
			);
		case "unreachable":
			return (
				<QuietCard
					id={id}
					state="unreachable"
					icon={CloudOff}
					action={
						// Not disabled while it asks: the button would lose the focus.
						<Button
							type="button"
							variant="ghost"
							size="xs"
							className="max-sm:h-11"
							aria-disabled={facts.retrying}
							onClick={() => !facts.retrying && facts.retry()}
							data-retry-document=""
						>
							<RotateCw {...uiIcon(14)} />
							{facts.retrying ? "Retrying…" : "Retry"}
						</Button>
					}
				>
					Documents cannot be reached.
				</QuietCard>
			);
	}
}

// --- In a sentence -----------------------------------------------------------------------------------------------------

/** What must not part from the sign: a word, or one character of a script that is written without spaces. */
const FIRST_WORD =
	/^(?:[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]|[^\s\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]{1,24})/u;

function SignAndWords({ icon: Glyph, words }: { icon: LucideIcon; words: ReactNode }) {
	const first = typeof words === "string" ? (FIRST_WORD.exec(words)?.[0] ?? "") : "";
	return (
		<>
			<span className="whitespace-nowrap">
				<Glyph {...uiIcon(14)} className="mr-1 inline-block align-[-2px]" />
				{first || "\u2060"}
			</span>
			{typeof words === "string" ? words.slice(first.length) : words}
		</>
	);
}

/** Its title, or the words the author gave it. `a`, and not a button: a long title has to break over two lines. */
function DocumentLink({ id, children }: { id: string; children: ReactNode }) {
	const places = useContext(DocumentPlacesContext);
	const facts = useDocumentFacts(id);
	const own = children === DOCUMENT_WORD ? undefined : children;
	if (!places) return <>{children}</>;
	if (facts.state === "missing" || facts.state === "trash") {
		const gone = facts.state === "trash" ? "document in Trash" : "document that is not available";
		return (
			<span
				className="text-muted"
				title={facts.state === "trash" ? "This document is in Trash." : "This document is not available."}
				data-document-link={id}
				data-document-state={facts.state}
			>
				<SignAndWords icon={facts.state === "trash" ? Trash2 : FileQuestion} words={own ?? gone} />
				{own !== undefined && <span className="sr-only"> ({gone})</span>}
			</span>
		);
	}
	const summary = facts.state === "ready" ? facts.summary : undefined;
	return (
		<a
			href={`${places.server}workspace/documents/${id}`}
			aria-current={places.openId === id ? "true" : undefined}
			className="rounded-xs text-blue no-underline outline-none hover:underline hover:decoration-current focus-visible:ring-2 focus-visible:ring-accent/40"
			onClick={(event) => {
				event.preventDefault();
				openWith(places, id)(event);
			}}
			data-document-link={id}
			data-document-state={facts.state}
		>
			<SignAndWords icon={iconOf(summary?.type)} words={own ?? (summary ? titleOf(summary) : DOCUMENT_WORD)} />
		</a>
	);
}

/** The text of a message, with the documents it names. */
export function MessageText({ text, className }: { text: string; className?: string }): ReactNode {
	const places = useContext(DocumentPlacesContext);
	const words = (part: string, key?: number) => (
		<Markdown key={key} text={part} highlightMentions {...(className !== undefined ? { className } : {})} />
	);
	if (!places) return words(text);
	const parts = splitMessage(text, places.server);
	const [only] = parts;
	return (
		<MarkdownDocumentLinkContext.Provider value={DocumentLink}>
			{parts.length === 1 && only?.kind === "text" ? (
				words(only.text)
			) : (
				<div className="flex min-w-0 flex-col gap-2">
					{parts.map((part, i) => (part.kind === "text" ? words(part.text, i) : <DocumentCard key={i} id={part.id} places={places} />))}
				</div>
			)}
		</MarkdownDocumentLinkContext.Provider>
	);
}

// --- Members rail ------------------------------------------------------------------------------------------------------

export interface RoomDocumentRow {
	id: string;
	/** Undefined until the document has answered. */
	title?: string;
	type?: string;
	/** Proposals that wait for the owner. */
	waits: number;
}

/** The documents of a room. Those that are gone are left out. */
export function useRoomDocumentRows(ids: readonly string[]): RoomDocumentRow[] {
	return useDocumentAnswers(ids).flatMap(({ id, answer }): RoomDocumentRow[] => {
		if (!answer) return [{ id, waits: 0 }];
		if (answer.state !== "ready") return [];
		const { summary } = answer;
		return [{ id, title: titleOf(summary), type: summary.type, waits: summary.openProposals ?? 0 }];
	});
}

export function DocumentRow({ row: { id, title = DOCUMENT_WORD, type, waits } }: { row: RoomDocumentRow }): ReactNode {
	const places = useContext(DocumentPlacesContext);
	if (!places) return null;
	const Glyph = iconOf(type);
	const isOpen = places.openId === id;
	return (
		<Pressable
			variant="row"
			aria-pressed={isOpen}
			onClick={openWith(places, id)}
			className={cn(
				"flex h-7 gap-2 rounded-sm px-2 text-ui hover:bg-hover hover:text-ink max-sm:h-11",
				isOpen ? "bg-hover text-ink" : "text-muted",
			)}
			title={title}
			data-room-document={id}
		>
			<span className="flex size-6 shrink-0 items-center justify-center">
				<Glyph {...uiIcon()} />
			</span>
			<span className="min-w-0 flex-1 truncate">{title}</span>
			{waits > 0 && <StatusDot tone="yellow" size="sm" label={`${count(waits, "proposal")} ${waits === 1 ? "waits" : "wait"} for you`} />}
		</Pressable>
	);
}

// --- Composer ------------------------------------------------------------------------------------------------------------

export function DocumentChip({ id, onRemove }: { id: string; onRemove: () => void }): ReactNode {
	const facts = useDocumentFacts(id);
	const { icon: Glyph, words } =
		facts.state === "ready"
			? { icon: iconOf(facts.summary.type), words: titleOf(facts.summary) }
			: facts.state === "trash"
				? { icon: Trash2, words: "Document in Trash" }
				: facts.state === "missing"
					? { icon: FileQuestion, words: "Document not available" }
					: { icon: FileText, words: DOCUMENT_WORD };
	return (
		<span
			className="inline-flex h-6 max-w-[280px] items-center gap-1.5 rounded-xs bg-soft pr-0.5 pl-2 text-meta font-medium text-ink max-sm:h-11"
			data-document-chip={id}
			data-document-state={facts.state}
		>
			<Glyph {...uiIcon(14)} className="shrink-0 text-muted" />
			<span className="min-w-0 truncate" title={words}>
				{words}
			</span>
			<IconButton type="button" size="icon-xs" label={`Remove ${words}`} className="size-5 rounded-xs max-sm:size-11" onClick={onRemove}>
				<X {...uiIcon(14)} />
			</IconButton>
		</span>
	);
}

const SEARCH_DELAY_MS = 200;
const PICKER_ROWS = 20;

function PickerList({ onPick }: { onPick: (id: string) => void }) {
	const api = useApi();
	const now = useNow(true, 60_000);
	const [search, setSearch] = useState("");
	const [query, setQuery] = useState("");
	const listRef = useRef<HTMLUListElement>(null);
	useEffect(() => {
		const timer = setTimeout(() => setQuery(search.trim()), SEARCH_DELAY_MS);
		return () => clearTimeout(timer);
	}, [search]);
	const found = useQuery({
		queryKey: ["documents", "picker", api.url(""), query],
		queryFn: async () => (await loadDocuments(api)).list({ ...(query ? { query } : {}), limit: PICKER_ROWS }),
		placeholderData: (previous) => previous,
		refetchOnMount: "always",
		networkMode: "always",
		retry: false,
	});
	const failure = useFailure(found);
	const items = found.data?.items ?? [];
	const rows = () => [...(listRef.current?.querySelectorAll<HTMLElement>("[data-pick-document]") ?? [])];
	const onListKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		event.preventDefault();
		const all = rows();
		const next = all.indexOf(document.activeElement as HTMLElement) + (event.key === "ArrowDown" ? 1 : -1);
		if (next < 0) event.currentTarget.parentElement?.querySelector("input")?.focus();
		else all[next]?.focus();
	};
	return (
		<div className="flex min-h-0 flex-col gap-1">
			<Input
				type="text"
				role="searchbox"
				value={search}
				placeholder="Search by title"
				aria-label="Search documents by title"
				spellCheck={false}
				className="max-sm:h-11"
				onChange={(event) => setSearch(event.target.value)}
				onKeyDown={(event) => {
					if (isComposing(event)) return;
					if (event.key === "ArrowDown") {
						event.preventDefault();
						rows()[0]?.focus();
					} else if (event.key === "Enter") {
						// It belongs to the search, not to the form of the message. What is listed must be what was typed.
						event.preventDefault();
						const [first] = items;
						if (first && query === search.trim() && !found.isPlaceholderData) onPick(first.id);
					}
				}}
				data-search-attachable=""
			/>
			{failure ? (
				<div className="flex h-7 items-center gap-2 px-2 text-ui text-muted max-sm:h-11" role="alert">
					<span className="min-w-0 flex-1 truncate">Documents cannot be reached.</span>
					<Button
						type="button"
						variant="ghost"
						size="xs"
						aria-disabled={found.isFetching}
						onClick={() => !found.isFetching && void found.refetch()}
					>
						{found.isFetching ? "Retrying…" : "Retry"}
					</Button>
				</div>
			) : found.isPending ? (
				<div className="flex flex-col gap-2 p-2" aria-busy="true">
					<Skeleton className="h-3 w-3/4" />
					<Skeleton className="h-3 w-1/2" />
				</div>
			) : items.length === 0 ? (
				<p className="flex min-h-7 items-center px-2 text-ui break-words text-muted" role="status">
					{query ? "No document has this title." : "No documents yet."}
				</p>
			) : (
				<ul ref={listRef} aria-label="Documents" className="max-h-[280px] overflow-y-auto" onKeyDown={onListKeyDown}>
					{items.map((item) => {
						const Glyph = iconOf(item.type);
						return (
							<li key={item.id}>
								<Pressable
									variant="row"
									className="flex h-7 gap-2 rounded-sm px-2 text-ui text-ink hover:bg-hover focus-visible:bg-hover focus-visible:ring-0 max-sm:h-11"
									onClick={() => onPick(item.id)}
									data-pick-document={item.id}
								>
									<Glyph {...uiIcon()} className="shrink-0 text-muted" />
									<span className="min-w-0 flex-1 truncate">{titleOf(item)}</span>
									<span className="shrink-0 text-meta text-subtle tnum">{editedAt(item.updatedAt, now)}</span>
								</Pressable>
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}

/** The `+` of the composer: a search over the documents of the server. */
export function DocumentPicker({ onPick, disabled = false }: { onPick: (id: string) => void; disabled?: boolean }): ReactNode {
	const [open, setOpen] = useState(false);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger
				disabled={disabled}
				render={
					<IconButton
						type="button"
						label="Attach a document"
						title="Attach a document"
						className="data-popup-open:bg-active data-popup-open:text-ink max-sm:size-11"
						data-attach-document=""
					/>
				}
			>
				<Plus {...uiIcon()} />
			</PopoverTrigger>
			<PopoverContent side="top" className="w-[min(320px,calc(100vw-24px))] p-1" aria-label="Attach a document" data-document-picker="">
				<PickerList
					onPick={(id) => {
						setOpen(false);
						onPick(id);
					}}
				/>
			</PopoverContent>
		</Popover>
	);
}
