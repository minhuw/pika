/**
 * Every document, recent first: create, open, rename, delete, import, and search by title. Needs no node. Without the
 * server it lists what this device has.
 */
import {
	createStore,
	DocumentError,
	type DocumentSummary,
	type DocumentsClient,
	type DocumentType,
	type KnownDocumentType,
	type LocalDocument,
	type Store,
} from "@pika/documents";
import { docAddress } from "@pika/documents/browser";
import { createMemoryDevice, type Holder, Outbox } from "@pika/outbox";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, FileQuestion, MoreHorizontal, Plus, Search, Trash2, Upload } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState } from "react";
import { uiIcon } from "../components/icons";
import { Callout, Checkbox, ConfirmDialog, cn, FileInput, Input, SkeletonLines, useToast } from "../components/ui";
import { Button } from "../components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { Pressable } from "../components/ui/pressable";
import { useFailure } from "../lib/hooks";
import { sanitize } from "../nodes/contract";
import { DocumentTrashView } from "./DocumentTrashView";
import { MoveToFolderDialog } from "./FolderDialogs";
import { edits, editsAtRisk, notSaved, takeHeld } from "./held";
import { errorText, isComposing, useStore } from "./hooks";
import { FilterChips, TagMenu } from "./LibraryFilters";
import { type DocumentFilter, LIST_KEY, useFolders } from "./library";
import type { DocumentMode, ModeExport } from "./mode";
import { type DocumentOutboxCounts, useDocumentOutboxCounts } from "./OnlyHere";
import { authorName, Time } from "./parts";
import { creatableTypes, DOCUMENT_TYPE_INFO, learnTypes, loadMode, type ModeLoaders, typeInfo } from "./registry";
import { returnFocusTo } from "./returnFocus";
import { TitleField } from "./TitleField";
import { exportDocument, exportsUnopened, formatFor, importDocument } from "./transfer";
import { type TrashCapability, trashOf } from "./trash";

/** Both lists: the server's under "server", this device's under "local". */
const TRASH_KEY = [...LIST_KEY, "trash"] as const;
const TRASH_COUNT_KEY = [...LIST_KEY, "trash-count"] as const;
const LOCAL_KEY = [...LIST_KEY, "local"] as const;
const SEARCH_DELAY_MS = 200;
const NO_FILTER: DocumentFilter = {};
const UNKNOWN_TRASH_CAPABILITY: Store<TrashCapability> = createStore<TrashCapability>("unknown");

/** What each type is good for, in the menu "New document". */
const GOOD_FOR: Readonly<Record<KnownDocumentType, string>> = {
	text: "Notes, plans and reports",
	slides: "Talks and presentations",
	diagram: "Flow charts and architecture",
	typst: "Papers and PDF",
	latex: "Papers with a journal's template",
	web: "Interactive pages and charts",
	table: "Records with filters and boards",
};

/** One of this device. `count`: how many edits only this device has, as the title of the open document says it; undefined for typed text. */
type DeviceDocument = LocalDocument & {
	isOnlyHere?: boolean;
	count?: number | undefined;
	/** The summary is from the server's list, which names the folder. One of this device does not. */
	isListed?: boolean;
};
const titleOf = ({ summary, deleted }: LocalDocument): string =>
	deleted && !summary ? "Title not known" : sanitize(summary?.title ?? "") || "Untitled";
const waitingFirst = (a: LocalDocument, b: LocalDocument): number =>
	Number(b.waiting > 0) - Number(a.waiting > 0) || (b.summary?.updatedAt ?? 0) - (a.summary?.updatedAt ?? 0);

/** `local.list()` computes waiting and edit counts directly from the outbox across all document entry kinds. */
function withCount(item: LocalDocument): DeviceDocument {
	const isTyped = item.waiting > 0 && item.edits === undefined;
	return { ...item, isOnlyHere: item.waiting > 0, count: isTyped ? undefined : item.edits };
}

/** Transient holder for renaming a document directly from the documents list without opening a session. */
function ListTitleField({
	client,
	documentId,
	initial,
	save,
	onEnd,
	onLost,
}: {
	client: DocumentsClient;
	documentId: string;
	initial: string;
	save: (name: string | null, began: string) => Promise<unknown>;
	onEnd: () => void;
	onLost: (message: string) => void;
}) {
	const [holder, setHolder] = useState<Holder | undefined>(undefined);
	useEffect(() => {
		const fallback = client.outbox ? undefined : new Outbox(createMemoryDevice(), { openThrottleMs: 0, beforeUnload: false });
		const outbox = client.outbox ?? fallback!;
		const opened = outbox.open(docAddress(documentId));
		setHolder(opened);
		return () => {
			setHolder((cur) => (cur === opened ? undefined : cur));
			void opened
				.close()
				.catch(() => {})
				.finally(() => fallback?.dispose());
		};
	}, [client.outbox, documentId]);
	return (
		<TitleField
			holder={holder}
			outbox={client.outbox}
			of="title"
			what="Title of the document"
			initial={initial}
			label="Document title"
			save={save}
			onEnd={onEnd}
			onLost={onLost}
		/>
	);
}

/** In a dialog that deletes: what is only on this device goes with the document and cannot come back from Trash. */
function LocalEditsGoToo({ counts, atRisk }: { counts: DocumentOutboxCounts; atRisk: boolean }) {
	const { drafts: count, cells, fields, unsynced, refused } = counts;
	return (
		<>
			{atRisk && <> Edits in an open window that are stored nowhere else will be lost for good.</>}
			{unsynced > 0 && (
				<> {unsynced === 1 ? "1 edit that was" : `${unsynced} edits that were`} not saved on the server will be lost for good.</>
			)}
			{refused > 0 && (
				<>
					{" "}
					{refused === 1 ? "1 reply or edit that could not be saved" : `${refused} replies or edits that could not be saved`} will be lost
					for good.
				</>
			)}
			{count > 0 && <> {count === 1 ? "1 comment that was" : `${count} comments that were`} not posted will be lost for good.</>}
			{cells > 0 && <> {cells === 1 ? "1 cell text that was" : `${cells} cell texts that were`} not saved will be lost for good.</>}
			{fields > 0 && <> {fields === 1 ? "1 text that was" : `${fields} texts that were`} not saved will be lost for good.</>}
			{counts.total > 0 && <> They stay only on this device, so Trash cannot bring them back.</>}
		</>
	);
}

export function DocumentsList({
	client,
	loaders,
	onOpen,
	cameFrom,
	startInTrash = false,
	onLeaveTrash,
	filter = NO_FILTER,
	onFilter,
}: {
	client: DocumentsClient;
	loaders: ModeLoaders;
	onOpen: (id: string) => void;
	/** The document that was just closed: its row takes the focus. */
	cameFrom?: string;
	/** Trash has an address (`?trash=1`), which leads here. */
	startInTrash?: boolean;
	onLeaveTrash?: () => void;
	filter?: DocumentFilter;
	onFilter?: (filter: DocumentFilter) => void;
}) {
	const queryClient = useQueryClient();
	const atRisk = useStore(editsAtRisk(client));
	const creatable = useStore(creatableTypes(client));
	const [search, setSearch] = useState("");
	const [query, setQuery] = useState("");
	const [renaming, setRenaming] = useState<string | null>(null);
	const [moving, setMoving] = useState<{ id: string; title: string; folder: string | undefined } | null>(null);
	const { folder, tag } = filter;
	const isFiltered = folder !== undefined || tag !== undefined;
	const [deleting, setDeleting] = useState<LocalDocument | null>(null);
	const [acknowledged, setAcknowledged] = useState(false);
	const [discarding, setDiscarding] = useState<DeviceDocument | null>(null);
	const [showTrash, setShowTrash] = useState(startInTrash);
	const [shownFilter, setShownFilter] = useState(filter);
	// A folder in the sidebar leads out of Trash.
	if (filter !== shownFilter) {
		setShownFilter(filter);
		setShowTrash(false);
	}
	const toast = useToast();
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notes, setNotes] = useState<readonly string[]>([]);
	/** The exports of each type whose menu was open. */
	const [exports, setExports] = useState<Partial<Record<DocumentType, readonly ModeExport[]>>>({});
	const [modes, setModes] = useState<readonly DocumentMode[]>();
	const fileRef = useRef<HTMLInputElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLUListElement>(null);

	useEffect(() => {
		const timer = setTimeout(() => setQuery(search.trim()), SEARCH_DELAY_MS);
		return () => clearTimeout(timer);
	}, [search]);
	useEffect(() => client.subscribeList(() => void queryClient.invalidateQueries({ queryKey: LIST_KEY })), [client, queryClient]);
	// A document that was left with unsent edits sends them itself, and the client does not tell when it has.
	useEffect(() => editsAtRisk(client).subscribe(() => void queryClient.invalidateQueries({ queryKey: LOCAL_KEY })), [client, queryClient]);

	const list = useInfiniteQuery({
		queryKey: [...LIST_KEY, "server", query, folder ?? null, tag ?? null],
		queryFn: async ({ pageParam }) => {
			const page = await client.list({
				...(query ? { query } : {}),
				...(folder === undefined ? {} : { folder }),
				...(tag === undefined ? {} : { tag }),
				...(pageParam ? { cursor: pageParam } : {}),
			});
			learnTypes(client, page);
			return page;
		},
		initialPageParam: "",
		getNextPageParam: (page) => page.next,
		placeholderData: (previous) => previous,
		// Nobody listened for changes while a document was open: its title and comments are likely different now.
		refetchOnMount: "always",
		// Offline, the request fails and the documents of this device are listed, instead of waiting for the connection behind a skeleton.
		networkMode: "always",
		refetchOnReconnect: "always",
	});
	const folders = useFolders(client);
	/** The server's Trash behind this client, when it has one: the count that names the entry at the foot of the list. */
	const trashClient = trashOf(client);
	const trashCapability = useStore(trashClient?.trashCapability ?? UNKNOWN_TRASH_CAPABILITY);
	const trashable = trashCapability === "supported";
	useEffect(() => {
		if (!trashClient) return;
		void trashClient.probeTrash();
	}, [trashClient]);
	const trashCount = useQuery({
		queryKey: TRASH_COUNT_KEY,
		queryFn: () => trashClient!.listTrashedDocuments({ limit: 1 }),
		enabled: Boolean(trashClient) && trashable && !showTrash,
		staleTime: 30_000,
		networkMode: "always",
	});
	const deletingCounts = useDocumentOutboxCounts(client.outbox, deleting?.id ?? "");
	const localList = useQuery({
		queryKey: LOCAL_KEY,
		queryFn: () => client.listLocal(),
		refetchOnMount: "always",
		networkMode: "always",
		retry: false,
	});
	const failure = useFailure(list);
	const localFailure = useFailure(localList);
	const deletingAtRisk = deleting ? atRisk.find((session) => session.id === deleting.id) : undefined;
	const deletingHasLocalLoss = deletingCounts.total > 0 || Boolean(deletingAtRisk);

	// Of a deleted one whose last text was just discarded the client lets go with the next list.
	const local = (localList.data ?? []).map(withCount).filter((item) => !item.deleted || item.isOnlyHere);
	/** The server gives no list, so this is the one of this device. */
	const onDevice = failure !== null && local.length > 0;
	const unreachable = failure instanceof DocumentError && failure.code === "unavailable";
	const documents = ((): DeviceDocument[] => {
		const found = local.filter((item) => titleOf(item).toLowerCase().includes(query.toLowerCase()));
		if (onDevice) return found.sort(waitingFirst);
		const known = new Map(local.map((item) => [item.id, item]));
		const listed = (list.data?.pages ?? [])
			.flatMap((page) => page.items)
			.map((summary) => ({ ...(known.get(summary.id) ?? withCount({ id: summary.id, waiting: 0 })), summary, isListed: true }));
		const ids = new Set(listed.map(({ id }) => id));
		// Only the server knows what is in a folder or has a tag.
		if (isFiltered) return listed;
		// The server's answer decides which documents there are, except for those with edits it does not have.
		return [...found.filter(({ id, isOnlyHere, deleted }) => (isOnlyHere || deleted) && !ids.has(id)).sort(waitingFirst), ...listed];
	})();
	const registered = DOCUMENT_TYPE_INFO.filter((info) => loaders[info.type]);
	/** Those that can be made here: both the server and this version know them. */
	const available = registered.filter((info) => creatable.includes(info.type));

	const asking = list.isFetching || localList.isFetching;
	/** The row that takes the focus back once it is there. */
	const returnTo = useRef(cameFrom);
	useEffect(() => {
		const id = returnTo.current;
		if (!id || renaming) return;
		// It may be in the list that is still on its way.
		if (asking && !documents.some((item) => item.id === id)) return;
		if (document.activeElement === document.body) {
			listRef.current?.querySelector<HTMLElement>(`[data-open-document="${CSS.escape(id)}"]`)?.focus();
		}
		returnTo.current = undefined;
	}, [asking, documents, renaming]);
	const stopRenaming = () => {
		returnTo.current = renaming ?? undefined;
		setRenaming(null);
	};

	/** Runs one action at a time and says what failed. */
	const act = async (label: string, failure: string, action: () => Promise<void>) => {
		if (busy) return;
		setBusy(label);
		setError(null);
		setNotes([]);
		try {
			await action();
		} catch (reason) {
			setError(`${failure}: ${errorText(reason)}`);
		} finally {
			setBusy(null);
			void queryClient.invalidateQueries({ queryKey: LIST_KEY });
		}
	};
	const create = (type: KnownDocumentType) =>
		void act("Creating…", "The document was not created", async () => {
			const created = await client.create({ type, title: "Untitled", idempotencyKey: crypto.randomUUID() });
			onOpen(created.id);
		});
	/** The picker must open within the click, so the formats load as soon as the menu does. */
	const loadFormats = () => {
		if (modes) return;
		Promise.all(registered.map((info) => loadMode(loaders, info.type))).then(setModes, (reason: unknown) =>
			setError(`Import is not available: ${errorText(reason)}`),
		);
	};
	const loadExports = (type: DocumentType) => {
		if (exports[type]) return;
		loadMode(loaders, type).then(
			(mode) => setExports((known) => ({ ...known, [type]: exportsUnopened(mode.exports) })),
			(reason: unknown) => setError(`Export is not available: ${errorText(reason)}`),
		);
	};
	const exportAs = (item: DocumentSummary, format: ModeExport) =>
		void act("Exporting…", `"${sanitize(item.title) || "Untitled"}" was not exported`, () =>
			exportDocument(client, item.id, format, (message, tone) =>
				tone === "error" ? setError(message) : setNotes((known) => [...known, message]),
			),
		);
	const formats = (modes ?? [])
		.filter((mode) => creatable.includes(mode.module.type))
		.flatMap((mode) => (mode.imports ?? []).map((format) => ({ type: mode.module.type, format })));
	/** ".md, .typ, .html": the first ending of each format, which is the usual one. */
	const endings = formats.map(({ format }) => format.accept.split(",")[0]?.trim()).join(", ");
	const importFiles = (files: File[]) => {
		const first = files[0];
		if (!first) return;
		const format = formatFor(
			formats.map((entry) => entry.format),
			first.name,
		);
		const entry = formats.find((item) => item.format === format);
		if (!entry) {
			setError(`"${first.name}" cannot be imported. These can: ${endings}.`);
			return;
		}
		void act("Importing…", `"${first.name}" was not imported`, async () => {
			const created = await importDocument(client, entry.type, entry.format, files);
			onOpen(created.id);
		});
	};

	const onListKeyDown = (event: ReactKeyboardEvent<HTMLUListElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-open-document]:not(:disabled)") ?? [])];
		const at = rows.indexOf(document.activeElement as HTMLElement);
		if (at < 0) return;
		event.preventDefault();
		rows[at + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
	};

	/** With the folders, which failed like the list. */
	const refetchAll = () => queryClient.invalidateQueries({ queryKey: LIST_KEY });
	const tryAgain = (refetch: () => unknown) => (
		<Button type="button" size="sm" variant="outline" className="ml-2" onClick={() => void refetch()}>
			Try again
		</Button>
	);

	if (showTrash && trashClient) {
		return (
			<DocumentTrashView
				trash={trashClient}
				onBack={() => {
					setShowTrash(false);
					onLeaveTrash?.();
				}}
				onRestored={() => {
					void queryClient.invalidateQueries({ queryKey: LIST_KEY });
				}}
			/>
		);
	}

	return (
		<div className="min-h-0 flex-1 overflow-y-auto scroll-stable" data-documents-list="">
			<div className="mx-auto w-full max-w-[860px] px-8 pt-8 pb-12 max-sm:px-4">
				<div className="flex items-center gap-2 max-sm:flex-col max-sm:items-stretch" data-documents-controls="">
					<div className="relative min-w-0 flex-1">
						<Search {...uiIcon(14)} className="pointer-events-none absolute top-1/2 left-[13px] -translate-y-1/2 text-subtle" />
						<Input
							ref={searchRef}
							// Not type="search": a browser clears that on Escape, also when the key only cancels a composition.
							type="text"
							role="searchbox"
							enterKeyHint="search"
							value={search}
							placeholder="Search by title"
							aria-label="Search documents by title"
							spellCheck={false}
							onChange={(event) => setSearch(event.target.value)}
							onKeyDown={(event) => {
								if (isComposing(event)) return;
								if (event.key === "Escape" && search) {
									event.preventDefault();
									setSearch("");
								} else if (event.key === "ArrowDown") {
									event.preventDefault();
									listRef.current?.querySelector<HTMLElement>("[data-open-document]:not(:disabled)")?.focus();
								}
							}}
							// The icon and the words stand over those of the rows.
							className="h-7 w-full rounded-sm border border-line bg-soft pr-2.5 pl-[39px] text-ui text-ink outline-none placeholder:text-subtle focus-visible:border-blue-glyph focus-visible:bg-page focus:shadow-none max-sm:h-11"
							data-search-documents=""
						/>
					</div>
					{folders && onFilter && <TagMenu client={client} filter={filter} onFilter={onFilter} />}
					<DropdownMenu onOpenChange={(open) => open && loadFormats()}>
						<DropdownMenuTrigger
							render={
								<Button type="button" size="md" className="max-sm:h-11 max-sm:w-full" disabled={busy !== null} data-new-document="" />
							}
						>
							<Plus {...uiIcon(14)} />
							{busy ?? "New document"}
							<ChevronDown {...uiIcon(14)} />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-[200px]" aria-label="New document">
							{available.map((info) => (
								<DropdownMenuItem key={info.type} onClick={() => create(info.type)} data-create-document={info.type}>
									<DropdownMenuIcon>
										<info.icon {...uiIcon(14)} />
									</DropdownMenuIcon>
									<span className="min-w-16">{info.label}</span>
									<DropdownMenuHint>{GOOD_FOR[info.type]}</DropdownMenuHint>
								</DropdownMenuItem>
							))}
							{(!modes || formats.length > 0) && available.length > 0 && (
								<>
									<DropdownMenuSeparator />
									<DropdownMenuItem disabled={!modes} onClick={() => fileRef.current?.click()} data-import-document="">
										<DropdownMenuIcon>
											<Upload {...uiIcon(14)} />
										</DropdownMenuIcon>
										Import a file…
										{endings && <DropdownMenuHint className="ml-auto">{endings}</DropdownMenuHint>}
									</DropdownMenuItem>
								</>
							)}
						</DropdownMenuContent>
					</DropdownMenu>
					<FileInput
						ref={fileRef}
						multiple
						hidden
						accept={formats.map(({ format }) => format.accept).join(",")}
						onChange={(event) => {
							const files = [...(event.target.files ?? [])];
							event.target.value = "";
							importFiles(files);
						}}
						data-import-files=""
					/>
				</div>

				{isFiltered && onFilter && (
					<div className="mt-3">
						<FilterChips filter={filter} onFilter={onFilter} />
					</div>
				)}
				{error && (
					<div className="mt-4" role="alert">
						<Callout tone="red">{error}</Callout>
					</div>
				)}
				{notes.length > 0 && (
					<div className="mt-4" role="status" data-documents-note="">
						<Callout>{notes.join(" ")}</Callout>
					</div>
				)}
				{onDevice ? (
					<div className="mt-4" role="status" data-documents-on-device="">
						<Callout
							tone={unreachable ? "neutral" : "yellow"}
							title={unreachable ? "The server cannot be reached" : "The documents could not be loaded"}
						>
							{!unreachable && `${errorText(failure)} `}These are {isFiltered ? "all documents" : "the documents"} on this device.
							{tryAgain(refetchAll)}
						</Callout>
					</div>
				) : (
					failure &&
					documents.length > 0 && (
						<div className="mt-4" role="alert">
							<Callout tone="yellow">This list may be out of date: {errorText(failure)}</Callout>
						</div>
					)
				)}
				{localFailure && (
					<div className="mt-4" role="alert" data-local-list-failed="">
						<Callout tone="red" title="The documents on this device could not be listed">
							{errorText(localFailure)}
							{tryAgain(localList.refetch)}
						</Callout>
					</div>
				)}
				{atRisk.map((session) => {
					const title = sanitize(session.summary.get()?.title ?? "") || "Untitled";
					return (
						<div key={session.id} className="mt-4" role="alert" data-edits-at-risk={session.id}>
							<Callout tone="red" title={`"${title}" is not saved`}>
								Its latest edits are stored neither on the server nor on this device. They are lost when this window is closed.
								<Button type="button" size="sm" variant="outline" className="ml-2" onClick={() => onOpen(session.id)}>
									Open
								</Button>
							</Callout>
						</div>
					);
				})}
				{(failure ? localList.isPending && !localFailure : list.isPending) ? (
					<div className="mt-8" aria-busy="true">
						<SkeletonLines lines={5} />
					</div>
				) : failure && !onDevice && documents.length === 0 ? (
					<div className="mt-4" role="alert">
						<Callout tone="red" title="The documents could not be loaded">
							{errorText(failure)}
							{tryAgain(refetchAll)}
						</Callout>
					</div>
				) : documents.length === 0 ? (
					<div className="py-20 text-center" data-documents-empty="">
						<h2 className="text-read font-semibold break-words text-ink">
							{query
								? `No document${onDevice ? " on this device" : isFiltered ? " here" : ""} is called "${query}"`
								: isFiltered
									? "No documents here"
									: "No documents yet"}
						</h2>
						{query ? (
							<Button
								type="button"
								variant="outline"
								className="mt-3"
								onClick={() => {
									setSearch("");
									searchRef.current?.focus();
								}}
								data-clear-search=""
							>
								Clear search
							</Button>
						) : isFiltered ? (
							<Button type="button" variant="outline" className="mt-3" onClick={() => onFilter?.({})} data-clear-filter="">
								Show all documents
							</Button>
						) : (
							<>
								<div className="mt-4 flex flex-wrap justify-center gap-2" role="group" aria-label="Create the first document">
									{available.map((info) => (
										<Button
											key={info.type}
											type="button"
											variant="outline"
											disabled={busy !== null}
											onClick={() => create(info.type)}
											data-create-first={info.type}
										>
											<info.icon {...uiIcon(14)} className="text-muted" />
											{info.label}
										</Button>
									))}
								</div>
							</>
						)}
					</div>
				) : (
					<ul ref={listRef} onKeyDown={onListKeyDown} className="mt-4 flex flex-col gap-px" aria-label="Documents">
						{documents.map((item) => {
							const { summary } = item;
							const info = summary && typeInfo(summary.type);
							// Without a summary the type is known once the server has answered.
							const canOpen = !summary || Boolean(info && loaders[info.type]);
							/** Set when the document can be exported. */
							const type = canOpen ? summary?.type : undefined;
							const Icon = info?.icon ?? FileQuestion;
							const title = titleOf(item);
							const editor = summary?.lastEditor && authorName(summary.lastEditor);
							const mark = [item.deleted && "Deleted elsewhere", item.isOnlyHere && notSaved(item.count)].filter(Boolean).join(" · ");
							return (
								<li key={item.id} className="group relative" data-document-row={item.id}>
									{renaming === item.id ? (
										<div className="flex h-12 items-center gap-3 px-3">
											<Icon {...uiIcon()} className="shrink-0 text-muted" />
											<ListTitleField
												client={client}
												documentId={item.id}
												initial={summary?.title ?? ""}
												// Not one of the actions of which one runs at a time: an export or import does not hold it up.
												save={async (name, began) => {
													await client.rename(item.id, name!, { expectedTitle: began });
													void queryClient.invalidateQueries({ queryKey: LIST_KEY });
												}}
												onEnd={stopRenaming}
												onLost={setError}
											/>
										</div>
									) : (
										<>
											<Pressable
												variant="row"
												type="button"
												disabled={!canOpen}
												onClick={() => onOpen(item.id)}
												className="h-12 gap-3 rounded-sm px-3 text-left not-disabled:group-hover:bg-hover focus-visible:-outline-offset-2"
												data-open-document={item.id}
											>
												<Icon {...uiIcon()} className="shrink-0 text-muted" />
												<span className="min-w-0 flex-1">
													<span className={cn("block truncate text-ui font-medium", canOpen ? "text-ink" : "text-muted")} title={title}>
														{title}
													</span>
													<span className="block truncate text-meta text-subtle">
														{mark && (
															<span
																className={item.deleted ? "text-red" : "text-yellow"}
																data-document-mark={item.deleted ? "deleted" : "waiting"}
															>
																{mark}
															</span>
														)}
														{mark && summary && " · "}
														{canOpen
															? [
																	info?.label,
																	summary?.folder && sanitize(summary.folder),
																	editor && `Edited by ${editor === "You" ? "you" : editor}`,
																]
																	.filter(Boolean)
																	.join(" · ")
															: "This version of pika cannot open this type"}
													</span>
												</span>
												{summary && summary.openThreads > 0 && (
													<span className="shrink-0 text-meta text-muted tnum">
														{summary.openThreads === 1 ? "1 comment" : `${summary.openThreads} comments`}
													</span>
												)}
												{/* The button of the menu takes the place of the time, so that both end where the bar above ends. */}
												<span className="flex min-w-7 shrink-0 justify-end group-hover:opacity-0 group-has-[[data-document-actions]:focus-visible]:opacity-0 group-has-[[data-document-actions][data-popup-open]]:opacity-0">
													{summary && <Time at={summary.updatedAt} />}
												</span>
											</Pressable>
											<DropdownMenu onOpenChange={(open) => open && type && loadExports(type)}>
												<DropdownMenuTrigger
													render={
														<Button
															type="button"
															variant="ghost"
															size="icon"
															aria-label={`Actions for ${title}`}
															className="absolute top-1/2 right-2 -translate-y-1/2 rounded-sm opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100 max-sm:size-11"
															data-document-actions={item.id}
														>
															{" "}
															<MoreHorizontal {...uiIcon()} />{" "}
														</Button>
													}
												/>
												<DropdownMenuContent
													align="end"
													className="min-w-[140px]"
													// The menu goes away with its row on "Rename", and would give the focus to what had it before.
													finalFocus={returnFocusTo(() =>
														listRef.current?.querySelector<HTMLElement>(`[data-document-actions="${CSS.escape(item.id)}"]`)?.focus(),
													)}
												>
													{!item.deleted && (
														<DropdownMenuItem onClick={() => setRenaming(item.id)} data-rename-document="">
															Rename
														</DropdownMenuItem>
													)}
													{folders && summary && !item.deleted && (
														<DropdownMenuItem
															onClick={() =>
																// In the server's list, no folder is the root. Elsewhere it is only not known.
																setMoving({ id: item.id, title: summary.title, folder: summary.folder ?? (item.isListed ? "" : undefined) })
															}
															data-move-document=""
														>
															Move to folder…
														</DropdownMenuItem>
													)}
													{type && !exports[type] && <DropdownMenuItem disabled>Export…</DropdownMenuItem>}
													{summary &&
														exports[summary.type]?.map((format) => (
															<DropdownMenuItem
																key={format.id}
																disabled={busy !== null}
																onClick={() => exportAs(summary, format)}
																data-export-document={format.id}
															>
																Export as {format.label}
															</DropdownMenuItem>
														))}
													{(type || !item.deleted) && <DropdownMenuSeparator />}
													{item.deleted ? (
														<DropdownMenuItem variant="destructive" onClick={() => setDiscarding(item)} data-discard-document="">
															Discard…
														</DropdownMenuItem>
													) : (
														<DropdownMenuItem
															onClick={() => {
																setAcknowledged(false);
																setDeleting(item);
															}}
															data-delete-document=""
														>
															{trashable ? "Move to Trash…" : "Delete…"}
														</DropdownMenuItem>
													)}
												</DropdownMenuContent>
											</DropdownMenu>
										</>
									)}
								</li>
							);
						})}
					</ul>
				)}
				{list.hasNextPage && !onDevice && (
					<div className="mt-3 text-center">
						<Button type="button" variant="ghost" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
							{list.isFetchingNextPage ? "Loading…" : "Show older documents"}
						</Button>
					</div>
				)}
				{trashClient && (
					<div className="mt-6 border-t border-line pt-3 text-center">
						<Button type="button" variant="ghost" size="sm" onClick={() => setShowTrash(true)} data-open-trash="">
							<Trash2 {...uiIcon(14)} />
							Trash{trashCount.data && trashCount.data.items.length > 0 ? " \u00b7 1 or more" : ""}
						</Button>
					</div>
				)}
			</div>
			{moving && (
				<MoveToFolderDialog
					client={client}
					document={moving}
					onClose={() => {
						returnTo.current = moving.id;
						setMoving(null);
					}}
				/>
			)}
			{deleting && (
				<ConfirmDialog
					title={trashable ? `Move "${titleOf(deleting)}" to Trash?` : `Delete "${titleOf(deleting)}"?`}
					confirmLabel={trashable ? "Move to Trash" : "Delete"}
					confirmDisabled={deletingHasLocalLoss && !acknowledged}
					onCancel={() => {
						setAcknowledged(false);
						setDeleting(null);
					}}
					onConfirm={() => {
						const { id } = deleting;
						const title = titleOf(deleting);
						const discardLocal = deletingHasLocalLoss && acknowledged;
						setAcknowledged(false);
						setDeleting(null);
						void act(
							trashable ? "Moving to Trash…" : "Deleting…",
							trashable ? "The document was not moved to Trash" : "The document was not deleted",
							async () => {
								await client.delete(id, discardLocal ? { discardLocal: true } : undefined);
								takeHeld(client, id)?.close();
								void queryClient.invalidateQueries({ queryKey: TRASH_KEY });
								if (trashable && trashClient) {
									toast.show(`"${title}" was moved to Trash.`, {
										timeout: 8_000,
										data: {
											actionLabel: "Restore",
											actionAttrs: { "data-restore-trashed": id },
											onAction: (toastId, manager) => {
												void trashClient
													.restoreDocument(id)
													.then(() => {
														manager.close(toastId);
														void queryClient.invalidateQueries({ queryKey: LIST_KEY });
														void queryClient.invalidateQueries({ queryKey: TRASH_KEY });
														toast.show(`"${title}" was restored.`);
													})
													.catch((reason: unknown) => {
														manager.update(toastId, {
															title: `Restore failed: ${errorText(reason)}`,
															type: "failed",
															timeout: 8_000,
														});
													});
											},
										},
									});
								}
							},
						);
					}}
				>
					{trashable
						? "The document, its comments, and its history move to Trash and stay recoverable for 30 days. After that they are deleted for good."
						: `The document, its comments, and its history are deleted for good. This cannot be undone.${trashCapability === "unsupported" ? " This server does not support Trash yet." : ""}`}
					<LocalEditsGoToo counts={deletingCounts} atRisk={Boolean(deletingAtRisk)} />
					{deletingHasLocalLoss && (
						<label className="mt-3 flex items-start gap-2 text-ui text-ink">
							<Checkbox checked={acknowledged} onCheckedChange={(checked) => setAcknowledged(checked === true)} data-ack-local-edits="" />
							<span>I understand these edits only on this device will be lost for good.</span>
						</label>
					)}
				</ConfirmDialog>
			)}
			{discarding && (
				<ConfirmDialog
					title={`Discard "${titleOf(discarding)}"?`}
					confirmLabel="Discard"
					onCancel={() => setDiscarding(null)}
					onConfirm={() => {
						const { id } = discarding;
						setDiscarding(null);
						void act("Discarding…", "The document was not discarded", async () => {
							await client.discardLocal(id);
							takeHeld(client, id)?.close();
						});
					}}
				>
					It was deleted elsewhere.{" "}
					{discarding.count === undefined ? "Your edits that were never sent" : `${edits(discarding.count)} only on this device`} will be
					lost for good.
				</ConfirmDialog>
			)}
		</div>
	);
}
