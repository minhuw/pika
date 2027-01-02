/**
 * One Bot item in a drawer beside its chat: number and wrapping title, status switcher with an inline note field
 * for Waiting/Done/Cancelled, standalone note addition beside Notes, body details, links, and notes newest first.
 * Unsaved notes use the same discard guard as `BotSettingsDrawer`, and the drawer cannot be closed while saving.
 */
import { QueryClientContext } from "@tanstack/react-query";
import { ArrowLeft, Bot, ExternalLink, FileText, Link2, Plus, X } from "lucide-react";
import { type FormEvent, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { AgentFace } from "../../../components/AgentFace";
import { DocumentLink, type DocumentPlaces, DocumentPlacesContext } from "../../../components/DocumentEmbed";
import { uiIcon } from "../../../components/icons";
import { Button, IconButton } from "../../../components/ui/button";
import { ConfirmDialog } from "../../../components/ui/confirm-dialog";
import { Drawer, DrawerContent, DrawerTitle } from "../../../components/ui/drawer";
import { ErrorState } from "../../../components/ui/empty-state";
import { Field, FormError } from "../../../components/ui/form-field";
import { Pressable } from "../../../components/ui/pressable";
import { Row, Section } from "../../../components/ui/section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui/select";
import { SkeletonLines } from "../../../components/ui/skeleton";
import { Textarea } from "../../../components/ui/textarea";
import { useToast } from "../../../components/ui/toast";
import {
	ApiContext,
	ApiError,
	apiErrorCode,
	type BotConversationSummary,
	type BotItemDetail,
	type BotItemStatus,
	type BotItemSummary,
	type UpdateBotItemRequest,
} from "../../../lib/api";
import { DOCUMENT_WORD, serverAddress } from "../../../lib/documentRefs";
import { useNow } from "../../../lib/hooks";
import { guardLeaving } from "../../../lib/leaveGuard";
import { usePhoneViewport } from "../../../lib/phone";
import { agentLabel, type NodeView } from "../../client";
import { sanitize } from "../../contract";
import { conversationTitle } from "./botActivity";
import {
	BOT_ITEM_STATUS_LABELS,
	BOT_ITEM_STATUS_META,
	BOT_ITEM_STATUSES,
	parseBotItemLink,
	statusPromptsForNote,
} from "./botItems";
import { errorText, formatTimeAgo } from "./types";

const CLOCK_MS = 30_000;

function isItemNotFound(failure: unknown): boolean {
	return failure instanceof ApiError && (failure.status === 404 || apiErrorCode(failure) === "item_not_found");
}

export interface BotItemDrawerProps {
	botId: string;
	botName: string;
	itemNo: number | null;
	summary?: BotItemSummary | undefined;
	itemsVersion?: number | undefined;
	loadItem: (botId: string, no: number) => Promise<BotItemDetail>;
	updateItem: (botId: string, no: number, input: UpdateBotItemRequest) => Promise<BotItemDetail>;
	nodes?: readonly NodeView[];
	conversations?: readonly BotConversationSummary[];
	onOpenAgent?: (nodeId: string, agentId: string) => void;
	onOpenDocument?: (docId: string) => void;
	onOpenConversation?: (convId: string) => void;
	onClose: () => void;
}

export function BotItemDrawer({
	botId,
	botName,
	itemNo,
	summary,
	itemsVersion = 0,
	loadItem,
	updateItem,
	nodes = [],
	conversations = [],
	onOpenAgent,
	onOpenDocument,
	onOpenConversation,
	onClose,
}: BotItemDrawerProps) {
	const phone = usePhoneViewport();
	const toast = useToast();
	const now = useNow(itemNo !== null, CLOCK_MS);
	const noteFieldId = useId();
	const outerPlaces = useContext(DocumentPlacesContext);
	const apiInContext = useContext(ApiContext);
	const queryClientInContext = useContext(QueryClientContext);

	const [shownNo, setShownNo] = useState<number | null>(itemNo);
	if (itemNo !== null && itemNo !== shownNo) setShownNo(itemNo);

	const [detail, setDetail] = useState<BotItemDetail | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [reloadError, setReloadError] = useState<string | null>(null);
	const [itemDeleted, setItemDeleted] = useState(false);
	const [retryTick, setRetryTick] = useState(0);

	const [noteOpen, setNoteOpen] = useState(false);
	const [pendingStatus, setPendingStatus] = useState<BotItemStatus | null>(null);
	const [savingStatus, setSavingStatus] = useState<BotItemStatus | null>(null);
	const [noteText, setNoteText] = useState("");
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [leaving, setLeaving] = useState<{ go: () => void } | null>(null);

	const loadSeqRef = useRef(0);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const loadItemRef = useRef(loadItem);
	loadItemRef.current = loadItem;
	const lastItemKeyRef = useRef<string | null>(null);
	const openKeyRef = useRef<string | null>(null);
	openKeyRef.current = itemNo !== null ? `${botId}:${itemNo}` : null;
	const detailRef = useRef<BotItemDetail | null>(detail);
	detailRef.current = detail;
	const savingRef = useRef(saving);
	savingRef.current = saving;
	const hasUnsavedNote = noteOpen && noteText.trim().length > 0;
	const hasUnsavedNoteRef = useRef(hasUnsavedNote);
	hasUnsavedNoteRef.current = hasUnsavedNote;
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const toastRef = useRef(toast);
	toastRef.current = toast;

	const resetNoteDraft = () => {
		setNoteOpen(false);
		setPendingStatus(null);
		setNoteText("");
		setSaveError(null);
	};

	const leaveRef = useRef<(go: () => void) => void>(() => {});
	leaveRef.current = (go: () => void) => {
		if (savingRef.current) return;
		if (hasUnsavedNoteRef.current) setLeaving({ go });
		else go();
	};
	const leave = (go: () => void) => leaveRef.current(go);
	const close = () => leave(() => onCloseRef.current());

	const atRisk = itemNo !== null && (saving || hasUnsavedNote);
	useEffect(() => {
		if (!atRisk) return;
		return guardLeaving((go) => {
			if (savingRef.current) return;
			setLeaving({
				go: () => {
					resetNoteDraft();
					onCloseRef.current();
					go();
				},
			});
		});
	}, [atRisk]);

	useEffect(() => {
		if (itemNo === null) return;
		const targetKey = `${botId}:${itemNo}`;
		const switching = lastItemKeyRef.current !== targetKey;
		lastItemKeyRef.current = targetKey;

		if (switching) {
			setDetail(null);
			setLoadError(null);
			setReloadError(null);
			setItemDeleted(false);
			setNoteOpen(false);
			setPendingStatus(null);
			setSavingStatus(null);
			setNoteText("");
			setSaveError(null);
			setLeaving(null);
		}

		const seq = ++loadSeqRef.current;
		const hadDetail = !switching && detailRef.current?.no === itemNo;
		if (!hadDetail) setLoading(true);
		setLoadError(null);
		setReloadError(null);

		void loadItemRef
			.current(botId, itemNo)
			.then((loaded) => {
				if (loadSeqRef.current !== seq) return;
				setDetail(loaded);
				setLoading(false);
				setLoadError(null);
				setReloadError(null);
				setItemDeleted(false);
			})
			.catch((failure: unknown) => {
				if (loadSeqRef.current !== seq) return;
				setLoading(false);
				if (isItemNotFound(failure)) {
					setItemDeleted(true);
					setLoadError(null);
					setReloadError(null);
					return;
				}
				const message = errorText(failure);
				if (detailRef.current?.no === itemNo) {
					setReloadError(message);
				} else {
					setLoadError(message);
				}
			});
	}, [botId, itemNo, itemsVersion, retryTick]);

	const documentPlaces = useMemo<DocumentPlaces | undefined>(() => {
		if (!apiInContext || !queryClientInContext) return undefined;
		if (outerPlaces) {
			return {
				...outerPlaces,
				open: (id: string) =>
					leaveRef.current(() => {
						onCloseRef.current();
						outerPlaces.open(id);
					}),
				openFull: (id: string) =>
					leaveRef.current(() => {
						onCloseRef.current();
						outerPlaces.openFull(id);
					}),
			};
		}
		if (!onOpenDocument) return undefined;
		const open = (id: string) =>
			leaveRef.current(() => {
				onCloseRef.current();
				onOpenDocument(id);
			});
		return { server: serverAddress(apiInContext.url("")), open, openFull: open };
	}, [apiInContext, onOpenDocument, outerPlaces, queryClientInContext]);

	const activeDetail = itemNo !== null && detail?.no === itemNo ? detail : null;
	const effectiveTitle = sanitize(activeDetail?.title ?? summary?.title ?? (shownNo !== null ? `Item ${shownNo}` : ""));
	const displayedStatus = savingStatus ?? pendingStatus ?? activeDetail?.status ?? summary?.status ?? "planned";

	const commitUpdate = async (input: UpdateBotItemRequest) => {
		if (itemNo === null || savingRef.current) return;
		const startedKey = `${botId}:${itemNo}`;
		setSaving(true);
		setSavingStatus(input.status ?? null);
		setSaveError(null);
		try {
			const updated = await updateItem(botId, itemNo, input);
			if (mountedRef.current && openKeyRef.current === startedKey) {
				setDetail(updated);
				setNoteOpen(false);
				setPendingStatus(null);
				setNoteText("");
				setSaveError(null);
			}
		} catch (failure) {
			const message = `Not saved: ${errorText(failure)}`;
			if (mountedRef.current && openKeyRef.current === startedKey) {
				setSaveError(message);
			} else {
				toastRef.current.show(message);
			}
		} finally {
			if (mountedRef.current) {
				setSaving(false);
				setSavingStatus(null);
			}
		}
	};

	const handleStatusChange = (next: BotItemStatus) => {
		if (!activeDetail || saving || itemDeleted) return;
		setSaveError(null);
		if (next === activeDetail.status) {
			setPendingStatus(null);
			if (!noteText.trim()) setNoteOpen(false);
			return;
		}
		if (statusPromptsForNote(next) || noteText.trim().length > 0) {
			setPendingStatus(next);
			setNoteOpen(true);
			return;
		}
		setPendingStatus(null);
		setNoteOpen(false);
		void commitUpdate({ status: next });
	};

	const handleNoteSubmit = (event: FormEvent) => {
		event.preventDefault();
		if (saving || itemDeleted) return;
		const trimmed = noteText.trim();
		if (!pendingStatus && !trimmed) return;
		void commitUpdate({
			...(pendingStatus ? { status: pendingStatus } : {}),
			...(trimmed ? { note: trimmed } : {}),
		});
	};

	const noteForm = noteOpen && (
		<form onSubmit={handleNoteSubmit} className="space-y-2.5 rounded-sm bg-soft p-3" data-bot-item-note-prompt={pendingStatus ?? "note"}>
			<Field label="Note" htmlFor={noteFieldId}>
				<Textarea
					id={noteFieldId}
					rows={3}
					value={noteText}
					onChange={(event) => setNoteText(event.target.value)}
					disabled={saving}
					autoFocus
					data-bot-item-note-input=""
				/>
			</Field>
			<div className="flex items-center justify-end gap-2">
				<Button
					type="button"
					variant="secondary"
					size="sm"
					disabled={saving}
					onClick={resetNoteDraft}
					data-bot-item-note-cancel=""
				>
					Cancel
				</Button>
				<Button
					type="submit"
					variant="primary"
					size="sm"
					disabled={saving || (!pendingStatus && !noteText.trim())}
					data-bot-item-note-save=""
				>
					Save
				</Button>
			</div>
		</form>
	);

	const notesNewestFirst = activeDetail ? [...activeDetail.notes].reverse() : [];

	return (
		<Drawer
			open={itemNo !== null}
			onOpenChange={(open, details) => {
				if (open) return;
				if (savingRef.current) {
					details.cancel();
					return;
				}
				if (hasUnsavedNoteRef.current) {
					details.cancel();
					setLeaving({ go: () => onCloseRef.current() });
					return;
				}
				onCloseRef.current();
			}}
		>
			<DrawerContent
				aria-modal="true"
				className={phone ? "w-full border-l-0" : undefined}
				data-bot-item-drawer={shownNo !== null ? String(shownNo) : undefined}
			>
				<div className="flex min-h-11 shrink-0 items-start gap-2 border-b border-line py-2 pr-2 pl-6 max-sm:pl-2">
					{phone && (
						<Button type="button" variant="ghost" className="h-11 shrink-0 px-2" disabled={saving} onClick={close} data-bot-item-back="">
							<ArrowLeft {...uiIcon()} />
							Back to chat
						</Button>
					)}
					{shownNo !== null && (
						<span className="mt-1 shrink-0 font-mono text-meta text-subtle tnum" data-bot-item-no={shownNo}>
							#{shownNo}
						</span>
					)}
					<DrawerTitle className="min-w-0 flex-1 py-0.5 [overflow-wrap:anywhere]">{effectiveTitle}</DrawerTitle>
					{!phone && (
						<IconButton type="button" label="Close" className="shrink-0" disabled={saving} onClick={close} data-bot-item-close="">
							<X {...uiIcon()} />
						</IconButton>
					)}
				</div>

				<div className="min-h-0 flex-1 space-y-5 overflow-y-auto scroll-stable px-6 py-4 max-sm:px-4">
					{loading && !activeDetail ? (
						<div data-bot-item-loading="">
							<SkeletonLines lines={3} />
						</div>
					) : itemDeleted && !activeDetail ? (
						<p role="status" className="rounded-sm bg-soft px-3 py-2 text-ui text-muted" data-bot-item-deleted="">
							This item was deleted.
						</p>
					) : loadError && !activeDetail ? (
						<div data-bot-item-error="">
							<ErrorState
								title="Could not load this item"
								error={loadError}
								retryLabel="Retry"
								onRetry={() => setRetryTick((n) => n + 1)}
							/>
						</div>
					) : activeDetail ? (
						<>
							{itemDeleted && (
								<p role="status" className="rounded-sm bg-soft px-3 py-2 text-ui text-muted" data-bot-item-deleted="">
									This item was deleted.
								</p>
							)}

							{reloadError && (
								<div className="flex items-center justify-between gap-2 text-meta text-muted" role="alert" data-bot-item-reload-error="">
									<span className="min-w-0 truncate" title={reloadError}>
										Could not load this item
									</span>
									<Button
										type="button"
										variant="ghost"
										size="xs"
										onClick={() => setRetryTick((n) => n + 1)}
										data-bot-item-reload-retry=""
									>
										Retry
									</Button>
								</div>
							)}

							<div className="space-y-2.5" data-bot-item-status-section="">
								<Row
									title="Status"
									className="py-0"
									right={
										<div className="w-[168px] shrink-0">
											<Select
												value={displayedStatus}
												onValueChange={(value) => {
													if (value) handleStatusChange(value as BotItemStatus);
												}}
												disabled={saving || itemDeleted}
											>
												<SelectTrigger aria-label="Status" data-bot-item-status-select="">
													<SelectValue>{BOT_ITEM_STATUS_LABELS[displayedStatus]}</SelectValue>
												</SelectTrigger>
												<SelectContent>
													{BOT_ITEM_STATUSES.map((status) => (
														<SelectItem key={status} value={status} data-bot-item-status-option={status}>
															{BOT_ITEM_STATUS_LABELS[status]}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</div>
									}
								/>

								{pendingStatus && noteForm}
								{saveError && <FormError data-bot-item-save-error="">{saveError}</FormError>}
							</div>

							{activeDetail.body.trim().length > 0 && (
								<Section density="compact" title="Details" data-bot-item-body="">
									<p className="whitespace-pre-wrap break-words text-ui text-ink">{sanitize(activeDetail.body)}</p>
								</Section>
							)}

							{activeDetail.links.length > 0 && (
								<Section density="compact" title="Links" data-bot-item-links="">
									<DocumentPlacesContext.Provider value={documentPlaces}>
										<div className="-mx-2 space-y-0.5">
											{activeDetail.links.map((raw) => (
												<ItemLinkRow
													key={raw}
													raw={raw}
													nodes={nodes}
													hasDocumentPlaces={Boolean(documentPlaces)}
													onOpenAgent={
														onOpenAgent
															? (nodeId, agentId) =>
																	leave(() => {
																		onClose();
																		onOpenAgent(nodeId, agentId);
																	})
															: undefined
													}
													onOpenDocument={
														onOpenDocument
															? (docId) =>
																	leave(() => {
																		onClose();
																		onOpenDocument(docId);
																	})
															: undefined
													}
												/>
											))}
										</div>
									</DocumentPlacesContext.Provider>
								</Section>
							)}

							<Section
								density="compact"
								title="Notes"
								{...(notesNewestFirst.length > 0 ? { count: notesNewestFirst.length } : {})}
								actions={
									!itemDeleted && (
										<IconButton
											type="button"
											label="Add note"
											size="icon-xs"
											disabled={saving}
											onClick={() => {
												setSaveError(null);
												setNoteOpen(true);
											}}
											data-bot-item-add-note=""
										>
											<Plus {...uiIcon(14)} />
										</IconButton>
									)
								}
								data-bot-item-notes=""
							>
								{!pendingStatus && noteOpen && <div className="mb-2">{noteForm}</div>}
								{notesNewestFirst.length > 0 && (
									<ul className="divide-y divide-line">
										{notesNewestFirst.map((note, index) => {
											const meta = BOT_ITEM_STATUS_META[note.status] ?? BOT_ITEM_STATUS_META.planned;
											const StatusIcon = meta.icon;
											const conv = note.convId ? conversations.find((c) => c.id === note.convId) : undefined;
											const convLabel = conv ? sanitize(conversationTitle(conv)) : "Open chat";
											const who = note.by === "bot" ? sanitize(botName) : "You";
											return (
												<li key={`${note.at}-${index}`} className="py-2.5 first:pt-1 last:pb-0" data-bot-item-note="">
													<div className="flex min-w-0 items-center gap-1.5 text-meta text-subtle">
														<StatusIcon {...uiIcon(14)} className={`shrink-0 ${meta.tone}`} aria-hidden="true" />
														<span className="shrink-0 font-medium text-muted">{meta.label}</span>
														<span aria-hidden="true">·</span>
														<span className="min-w-0 truncate">{who}</span>
														<span className="ml-auto shrink-0 tnum">{formatTimeAgo(note.at, now)}</span>
													</div>
													<p className="mt-1 whitespace-pre-wrap break-words text-ui text-ink">{sanitize(note.text)}</p>
													{note.by === "bot" && note.convId && onOpenConversation && (
														<div className="mt-1">
															<Pressable
																type="button"
																variant="unstyled"
																onClick={() =>
																	leave(() => {
																		onClose();
																		onOpenConversation(note.convId!);
																	})
																}
																className="max-w-full truncate text-meta text-blue hover:underline"
																data-bot-item-note-conv={note.convId}
															>
																{convLabel}
															</Pressable>
														</div>
													)}
												</li>
											);
										})}
									</ul>
								)}
							</Section>
						</>
					) : null}
				</div>

				{leaving && itemNo !== null && (
					<ConfirmDialog
						title="Discard unsaved note?"
						confirmLabel="Discard"
						label="confirm-close-bot-item"
						onCancel={() => setLeaving(null)}
						onConfirm={() => {
							const go = leaving.go;
							setLeaving(null);
							resetNoteDraft();
							go();
						}}
					>
						<p>Your note is not saved and will be lost.</p>
					</ConfirmDialog>
				)}
			</DrawerContent>
		</Drawer>
	);
}

const LINK_ROW = "flex h-7 w-full items-center gap-2 rounded-sm px-2 text-ui text-ink hover:bg-hover max-sm:h-11";
const PLAIN_LINK_ROW = "flex min-h-7 w-full items-center gap-2 px-2 text-ui text-muted max-sm:min-h-11";

function ItemLinkRow({
	raw,
	nodes,
	hasDocumentPlaces,
	onOpenAgent,
	onOpenDocument,
}: {
	raw: string;
	nodes: readonly NodeView[];
	hasDocumentPlaces: boolean;
	onOpenAgent: ((nodeId: string, agentId: string) => void) | undefined;
	onOpenDocument: ((docId: string) => void) | undefined;
}) {
	const parsed = parseBotItemLink(raw);

	if (parsed.kind === "agent") {
		const node = nodes.find((n) => n.info.id === parsed.nodeId);
		const agent = node?.agents?.find((a) => a.agentId === parsed.agentId && !a.archived);
		if (!node || !agent) {
			return (
				<div className={PLAIN_LINK_ROW} data-bot-item-link={raw} data-bot-item-link-gone="">
					<span className="grid size-6 shrink-0 place-items-center text-subtle">
						<Bot {...uiIcon(14)} aria-hidden="true" />
					</span>
					<span className="min-w-0 flex-1 truncate">{parsed.agentId}</span>
					<span className="shrink-0 text-meta text-subtle">{node ? sanitize(node.info.name) : parsed.nodeId}</span>
				</div>
			);
		}
		const online = node.link.kind === "ready";
		const label = agentLabel(agent);
		const machine = sanitize(node.info.name);
		const end = !node.info.online ? `${machine} · Offline` : machine;
		const content = (
			<>
				<span className="grid size-6 shrink-0 place-items-center text-muted">
					<AgentFace agent={agent} node={parsed.nodeId} dim={24} offline={!online} />
				</span>
				<span className="min-w-0 flex-1 truncate">{label}</span>
				<span className="shrink-0 text-meta text-subtle">{end}</span>
			</>
		);
		if (onOpenAgent) {
			return (
				<Pressable
					variant="row"
					className={LINK_ROW}
					title={`${label} (${end})`}
					onClick={() => onOpenAgent(parsed.nodeId, parsed.agentId)}
					data-bot-item-link={raw}
				>
					{content}
				</Pressable>
			);
		}
		return (
			<div className={PLAIN_LINK_ROW} data-bot-item-link={raw}>
				{content}
			</div>
		);
	}

	if (parsed.kind === "doc") {
		if (hasDocumentPlaces) {
			return (
				<div className="flex min-h-7 items-center px-2 text-ui max-sm:min-h-11" data-bot-item-link={raw}>
					<DocumentLink id={parsed.docId}>{DOCUMENT_WORD}</DocumentLink>
				</div>
			);
		}
		const content = (
			<>
				<span className="grid size-6 shrink-0 place-items-center text-muted">
					<FileText {...uiIcon(14)} aria-hidden="true" />
				</span>
				<span className="min-w-0 flex-1 truncate">{DOCUMENT_WORD}</span>
			</>
		);
		if (onOpenDocument) {
			return (
				<Pressable variant="row" className={LINK_ROW} onClick={() => onOpenDocument(parsed.docId)} data-bot-item-link={raw}>
					{content}
				</Pressable>
			);
		}
		return (
			<div className={PLAIN_LINK_ROW} data-bot-item-link={raw}>
				{content}
			</div>
		);
	}

	if (parsed.kind === "url") {
		return (
			<a
				href={parsed.href}
				target="_blank"
				rel="noopener noreferrer"
				className={LINK_ROW}
				title={parsed.href}
				data-bot-item-link={raw}
			>
				<span className="grid size-6 shrink-0 place-items-center text-muted">
					<ExternalLink {...uiIcon(14)} aria-hidden="true" />
				</span>
				<span className="min-w-0 flex-1 truncate text-ink underline decoration-line-strong underline-offset-2">{parsed.label}</span>
			</a>
		);
	}

	return (
		<div className={PLAIN_LINK_ROW} data-bot-item-link={raw}>
			<span className="grid size-6 shrink-0 place-items-center text-subtle">
				<Link2 {...uiIcon(14)} aria-hidden="true" />
			</span>
			<span className="min-w-0 flex-1 truncate">{sanitize(parsed.raw)}</span>
		</div>
	);
}
