/**
 * One Bot item in a drawer beside its chat: number and wrapping title, status switcher with an inline note field
 * for Waiting/Done/Cancelled, standalone note addition beside Notes, body details, links, and notes newest first.
 * Unsaved notes use the same discard guard as `BotSettingsDrawer`, and the drawer cannot be closed while saving.
 */
import { QueryClientContext } from "@tanstack/react-query";
import { ArrowLeft, Bot, Ellipsis, ExternalLink, FileText, Link2, Pencil, Plus, Trash2, X } from "lucide-react";
import { type FormEvent, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { AgentFace } from "../../../components/AgentFace";
import { DocumentLink, type DocumentPlaces, DocumentPlacesContext } from "../../../components/DocumentEmbed";
import { uiIcon } from "../../../components/icons";
import { Button, IconButton } from "../../../components/ui/button";
import { ConfirmDialog } from "../../../components/ui/confirm-dialog";
import { Drawer, DrawerContent, DrawerTitle } from "../../../components/ui/drawer";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu";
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
	type BotItemDetailResponse,
	type BotItemStatus,
	type BotItemSummary,
	type CreateBotItemRequest,
	type UpdateBotItemRequest,
} from "../../../lib/api";
import { DOCUMENT_WORD, serverAddress } from "../../../lib/documentRefs";
import { useNow } from "../../../lib/hooks";
import { guardLeaving } from "../../../lib/leaveGuard";
import { usePhoneViewport } from "../../../lib/phone";
import { agentLabel, type NodeView } from "../../client";
import { type AttentionItem, type AttentionResolveRequest, type AttentionUpdated, sanitize } from "../../contract";
import { AttentionQuestion } from "../AttentionQuestion";
import { type BotAttentionFeed, conversationTitle } from "./botActivity";
import { BotItemForm, type BotItemFormGuard } from "./BotItemForm";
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

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((item, index) => item === b[index]);
}

export interface BotItemDrawerProps {
	botId: string;
	botName: string;
	itemNo: number | null;
	creating?: boolean;
	createKey?: number;
	summary?: BotItemSummary | undefined;
	itemsVersion?: number | undefined;
	loadItem: (botId: string, no: number) => Promise<BotItemDetailResponse>;
	createItem?: (botId: string, input: CreateBotItemRequest) => Promise<BotItemDetail>;
	updateItem: (botId: string, no: number, input: UpdateBotItemRequest) => Promise<BotItemDetail>;
	deleteItem?: (botId: string, no: number) => Promise<void>;
	onDeleted?: (no: number) => void;
	attention?: BotAttentionFeed | undefined;
	onAttentionUpdated?: ((listener: (event: AttentionUpdated) => void) => () => void) | undefined;
	onResolveAttention?: ((itemId: string, req: AttentionResolveRequest) => Promise<unknown>) | undefined;
	nodes?: readonly NodeView[];
	conversations?: readonly BotConversationSummary[];
	onOpenAgent?: (nodeId: string, agentId: string) => void;
	onOpenDocument?: (docId: string) => void;
	onOpenConversation?: (convId: string) => void;
	onClose: () => void;
	/** Target to focus when the drawer closes (`false` lets the caller restore focus itself). */
	finalFocus?: boolean | (() => HTMLElement | null | boolean);
}

const CLEAN_FORM: BotItemFormGuard = { dirty: false, saving: false };

export function BotItemDrawer({
	botId,
	botName,
	itemNo,
	creating = false,
	createKey = 0,
	summary,
	itemsVersion = 0,
	loadItem,
	createItem,
	updateItem,
	deleteItem,
	onDeleted,
	attention,
	onAttentionUpdated,
	onResolveAttention,
	nodes = [],
	conversations = [],
	onOpenAgent,
	onOpenDocument,
	onOpenConversation,
	onClose,
	finalFocus,
}: BotItemDrawerProps) {
	const phone = usePhoneViewport();
	const toast = useToast();
	const isOpen = creating || itemNo !== null;
	const now = useNow(isOpen && !creating, CLOCK_MS);
	const noteFieldId = useId();
	const outerPlaces = useContext(DocumentPlacesContext);
	const apiInContext = useContext(ApiContext);
	const queryClientInContext = useContext(QueryClientContext);

	const [shownNo, setShownNo] = useState<number | null>(itemNo);
	if (itemNo !== null && itemNo !== shownNo) setShownNo(itemNo);

	const [detail, setDetail] = useState<BotItemDetail | null>(null);
	const [detailQuestions, setDetailQuestions] = useState<readonly AttentionItem[]>([]);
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
	const [editing, setEditing] = useState(false);
	const [formGuard, setFormGuard] = useState<BotItemFormGuard>(CLEAN_FORM);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [deleting, setDeleting] = useState(false);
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
	openKeyRef.current = !creating && itemNo !== null ? `${botId}:${itemNo}` : null;
	const detailRef = useRef<BotItemDetail | null>(detail);
	detailRef.current = detail;

	const busySaving = saving || deleting || formGuard.saving;
	const busySavingRef = useRef(busySaving);
	busySavingRef.current = busySaving;
	const hasUnsavedNote = !creating && !editing && noteOpen && noteText.trim().length > 0;
	const hasUnsavedForm = (creating || editing) && formGuard.dirty;
	const hasUnsaved = hasUnsavedNote || hasUnsavedForm;
	const hasUnsavedRef = useRef(hasUnsaved);
	hasUnsavedRef.current = hasUnsaved;
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const toastRef = useRef(toast);
	toastRef.current = toast;

	const handleFormGuardChange = useCallback((next: BotItemFormGuard) => {
		busySavingRef.current = saving || deleting || next.saving;
		setFormGuard(next);
	}, [deleting, saving]);

	const resetNoteDraft = () => {
		setNoteOpen(false);
		setPendingStatus(null);
		setNoteText("");
		setSaveError(null);
	};

	const leaveRef = useRef<(go: () => void) => void>(() => {});
	leaveRef.current = (go: () => void) => {
		if (busySavingRef.current) return;
		if (hasUnsavedRef.current) setLeaving({ go });
		else go();
	};
	const leave = (go: () => void) => leaveRef.current(go);
	const close = () => leave(() => onCloseRef.current());

	const atRisk = isOpen && (busySaving || hasUnsaved);
	useEffect(() => {
		if (!atRisk) return;
		return guardLeaving((go) => {
			if (busySavingRef.current) return;
			setLeaving({
				go: () => {
					resetNoteDraft();
					setEditing(false);
					setFormGuard(CLEAN_FORM);
					onCloseRef.current();
					go();
				},
			});
		});
	}, [atRisk]);

	useEffect(() => {
		if (creating || itemNo === null) {
			setEditing(false);
			setFormGuard(CLEAN_FORM);
			setConfirmDelete(false);
			setLeaving(null);
			return;
		}
		const targetKey = `${botId}:${itemNo}`;
		const switching = lastItemKeyRef.current !== targetKey;
		lastItemKeyRef.current = targetKey;

		if (switching) {
			setDetail(null);
			setDetailQuestions([]);
			setLoadError(null);
			setReloadError(null);
			setItemDeleted(false);
			setNoteOpen(false);
			setPendingStatus(null);
			setSavingStatus(null);
			setNoteText("");
			setSaveError(null);
			setEditing(false);
			setFormGuard(CLEAN_FORM);
			setConfirmDelete(false);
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
				setDetail(loaded.item);
				setDetailQuestions(Array.isArray(loaded.questions) ? loaded.questions : []);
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
	}, [botId, creating, itemNo, itemsVersion, retryTick]);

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

	const activeDetail = !creating && itemNo !== null && detail?.no === itemNo ? detail : null;
	const activeQuestions = !creating && itemNo !== null && detail?.no === itemNo ? detailQuestions : [];
	const liveFeedReady = Boolean(attention && !attention.loading && attention.error === null && !attention.unsupported);
	const liveOpenQuestion = activeDetail
		? attention?.items.find((q) => q.botId === botId && q.state === "open" && q.item?.no === activeDetail.no)
		: undefined;
	const lostQuestionEntry = activeDetail
		? attention?.lost?.find((entry) => entry.item.botId === botId && entry.item.item?.no === activeDetail.no)
		: undefined;
	const detailOpenQuestion = activeDetail && !liveFeedReady ? activeQuestions.find((q) => q.state === "open") : undefined;
	const openQuestion = liveOpenQuestion ?? lostQuestionEntry?.item ?? detailOpenQuestion;
	const openQuestionLost = Boolean(!liveOpenQuestion && lostQuestionEntry);
	const earlierQuestions = useMemo(() => {
		const byId = new Map<string, AttentionItem>();
		for (const q of activeQuestions) {
			if (q.state === "open") continue;
			byId.set(q.itemId, q);
		}
		if (activeDetail && attention) {
			for (const q of attention.items) {
				if (q.botId !== botId || q.item?.no !== activeDetail.no || q.state === "open") continue;
				byId.set(q.itemId, q);
			}
		}
		if (openQuestionLost && openQuestion) {
			byId.delete(openQuestion.itemId);
		}
		return [...byId.values()].sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt));
	}, [activeDetail, activeQuestions, attention, botId, openQuestion, openQuestionLost]);

	const watchedQuestionIdsRef = useRef<ReadonlySet<string>>(new Set());
	watchedQuestionIdsRef.current = new Set([
		...(openQuestion ? [openQuestion.itemId] : []),
		...activeQuestions.map((q) => q.itemId),
	]);

	// Refresh item questions when any question of this item changes (including delivery settle without a higher attentionSeq).
	useEffect(() => {
		if (!onAttentionUpdated || creating || itemNo === null) return;
		return onAttentionUpdated((event) => {
			if (event.kind !== "bot_question" && event.kind !== "agent_question") return;
			if (watchedQuestionIdsRef.current.has(event.itemId) || event.state === "open") {
				setRetryTick((n) => n + 1);
			}
		});
	}, [creating, itemNo, onAttentionUpdated]);

	const resolveQuestion = onResolveAttention
		? onResolveAttention
		: apiInContext
			? (id: string, req: AttentionResolveRequest) => apiInContext.resolveAttention(id, req)
			: undefined;

	const handleResolveQuestion = resolveQuestion
		? async (questionId: string, req: AttentionResolveRequest) => {
				const startedKey = `${botId}:${itemNo}`;
				try {
					const res = await resolveQuestion(questionId, req);
					if (
						mountedRef.current &&
						openKeyRef.current === startedKey &&
						res &&
						typeof res === "object" &&
						"item" in res &&
						res.item
					) {
						const updated = res.item as AttentionItem;
						setDetailQuestions((prev) => [updated, ...prev.filter((q) => q.itemId !== updated.itemId)]);
					}
					return res;
				} catch (failure) {
					if (!mountedRef.current || openKeyRef.current !== startedKey) {
						if (!(failure instanceof ApiError && failure.status === 409)) {
							toastRef.current.show(`Not sent: ${errorText(failure)}`);
						}
					}
					throw failure;
				}
			}
		: undefined;

	const effectiveTitle = creating
		? "New item"
		: sanitize(activeDetail?.title ?? summary?.title ?? (shownNo !== null ? `Item ${shownNo}` : ""));
	const displayedStatus = savingStatus ?? pendingStatus ?? activeDetail?.status ?? summary?.status ?? "planned";

	const handleCreate = async (input: CreateBotItemRequest) => {
		if (!createItem) throw new Error("Creating items is unavailable.");
		const created = await createItem(botId, input);
		// If a lost reply replayed the first version for this requestId after the owner edited the form, apply the new words.
		const diff: UpdateBotItemRequest = {};
		if (created.title !== input.title) diff.title = input.title;
		if ((created.body ?? "") !== (input.body ?? "")) diff.body = input.body ?? "";
		if (input.status !== undefined && created.status !== input.status) diff.status = input.status;
		const wantedLinks = input.links ?? [];
		if (!sameStringList(created.links, wantedLinks)) diff.links = wantedLinks;
		const wantedNote = input.note?.trim();
		if (wantedNote && !created.notes.some((entry) => entry.by === "owner" && entry.text === wantedNote)) {
			diff.note = wantedNote;
		}
		if (Object.keys(diff).length > 0) {
			await updateItem(botId, created.no, diff);
		}
		if (mountedRef.current) {
			setFormGuard(CLEAN_FORM);
			onCloseRef.current();
		}
	};

	const handleEditSave = async (input: UpdateBotItemRequest) => {
		if (!activeDetail) return;
		const updated = await updateItem(botId, activeDetail.no, input);
		if (mountedRef.current) {
			setDetail(updated);
			setEditing(false);
			setFormGuard(CLEAN_FORM);
			resetNoteDraft();
		}
	};

	const handleDelete = async () => {
		if (!activeDetail || !deleteItem || deleting) return;
		const targetNo = activeDetail.no;
		const startedKey = `${botId}:${targetNo}`;
		setDeleting(true);
		setSaveError(null);
		try {
			await deleteItem(botId, targetNo);
		} catch (failure) {
			if (!isItemNotFound(failure)) {
				const reason = errorText(failure).trim();
				const message = reason ? `Not deleted: ${reason}` : "Not deleted";
				if (mountedRef.current && openKeyRef.current === startedKey) {
					setDeleting(false);
					setConfirmDelete(false);
					setSaveError(message);
				} else {
					toastRef.current.show(message);
				}
				return;
			}
		}
		if (mountedRef.current) {
			setDeleting(false);
			setConfirmDelete(false);
			resetNoteDraft();
			onDeleted?.(targetNo);
			onCloseRef.current();
		}
	};

	const commitUpdate = async (input: UpdateBotItemRequest) => {
		if (itemNo === null || busySavingRef.current) return;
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
			open={isOpen}
			onOpenChange={(open, details) => {
				if (open) return;
				if (busySavingRef.current) {
					details.cancel();
					return;
				}
				if (hasUnsavedRef.current) {
					details.cancel();
					setLeaving({ go: () => onCloseRef.current() });
					return;
				}
				setEditing(false);
				setFormGuard(CLEAN_FORM);
				onCloseRef.current();
			}}
		>
			<DrawerContent
				aria-modal="true"
				{...(finalFocus !== undefined ? { finalFocus } : {})}
				className={phone ? "w-full border-l-0" : undefined}
				data-bot-item-drawer={creating ? "new" : shownNo !== null ? String(shownNo) : undefined}
			>
				<div className="flex min-h-11 shrink-0 items-start gap-2 border-b border-line py-2 pr-2 pl-6 max-sm:py-0 max-sm:pl-2">
					{phone && (
						<Button type="button" variant="ghost" className="h-11 shrink-0 px-2" disabled={busySaving} onClick={close} data-bot-item-back="">
							<ArrowLeft {...uiIcon()} />
							Back to chat
						</Button>
					)}
					{!creating && shownNo !== null && (
						<span className="mt-[5px] shrink-0 font-mono text-meta text-subtle tnum max-sm:mt-[13px]" data-bot-item-no={shownNo}>
							#{shownNo}
						</span>
					)}
					<DrawerTitle className="min-w-0 flex-1 py-[3px] [overflow-wrap:anywhere] max-sm:py-[11px]">{effectiveTitle}</DrawerTitle>
					{!creating && activeDetail && !editing && !itemDeleted && (
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<IconButton
										type="button"
										label={`Actions for item ${activeDetail.no}`}
										className="shrink-0 max-sm:size-11"
										disabled={busySaving}
										data-bot-item-menu=""
									>
										<Ellipsis {...uiIcon()} />
									</IconButton>
								}
							/>
							<DropdownMenuContent align="end">
								<DropdownMenuItem
									onClick={() =>
										leave(() => {
											resetNoteDraft();
											setEditing(true);
										})
									}
									data-bot-item-edit=""
								>
									<DropdownMenuIcon>
										<Pencil {...uiIcon(14)} />
									</DropdownMenuIcon>
									Edit
								</DropdownMenuItem>
								{deleteItem && (
									<>
										<DropdownMenuSeparator />
										<DropdownMenuItem variant="destructive" onClick={() => setConfirmDelete(true)} data-bot-item-delete="">
											<DropdownMenuIcon>
												<Trash2 {...uiIcon(14)} />
											</DropdownMenuIcon>
											Delete
										</DropdownMenuItem>
									</>
								)}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
					{!phone && (
						<IconButton type="button" label="Close" className="shrink-0" disabled={busySaving} onClick={close} data-bot-item-close="">
							<X {...uiIcon()} />
						</IconButton>
					)}
				</div>

				<div className="min-h-0 flex-1 space-y-5 overflow-y-auto scroll-stable px-6 py-4 max-sm:px-4">
					{creating ? (
						<BotItemForm
							key={`create-${createKey}`}
							mode="create"
							onSubmit={handleCreate}
							onCancel={() => {
								setFormGuard(CLEAN_FORM);
								onCloseRef.current();
							}}
							onGuardChange={handleFormGuardChange}
						/>
					) : loading && !activeDetail ? (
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
					) : activeDetail && editing ? (
						<BotItemForm
							key={`edit-${activeDetail.no}`}
							mode="edit"
							initial={activeDetail}
							onSubmit={handleEditSave}
							onCancel={() => {
								setFormGuard(CLEAN_FORM);
								setEditing(false);
							}}
							onGuardChange={handleFormGuardChange}
						/>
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

							{openQuestion && (
								<div
									className="rounded-sm border border-line bg-raised px-3.5 py-3 dark:border-line-strong dark:bg-float"
									data-bot-item-question={openQuestion.itemId}
								>
									<AttentionQuestion
										key={openQuestion.itemId}
										item={openQuestion}
										from="item"
										lost={openQuestionLost}
										onResolve={handleResolveQuestion}
										onForget={attention?.forget}
										onOpenAgent={onOpenAgent}
										nodes={nodes}
									/>
								</div>
							)}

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

							{earlierQuestions.length > 0 && (
								<Section density="compact" title="Questions" count={earlierQuestions.length} data-bot-item-questions="">
									<ul className="divide-y divide-line">
										{earlierQuestions.map((q) => (
											<li key={q.itemId} className="py-2.5 first:pt-1 last:pb-0" data-bot-item-earlier-question={q.itemId}>
												<AttentionQuestion
													item={q}
													from="item"
													compact
													onForget={attention?.forget}
													onOpenAgent={onOpenAgent}
													nodes={nodes}
												/>
											</li>
										))}
									</ul>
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

				{leaving && isOpen && (
					<ConfirmDialog
						title={hasUnsavedForm ? "Discard unsaved changes?" : "Discard unsaved note?"}
						confirmLabel="Discard"
						label="confirm-close-bot-item"
						onCancel={() => setLeaving(null)}
						onConfirm={() => {
							const go = leaving.go;
							setLeaving(null);
							resetNoteDraft();
							setEditing(false);
							setFormGuard(CLEAN_FORM);
							go();
						}}
					>
						<p>{hasUnsavedForm ? "Your changes are not saved and will be lost." : "Your note is not saved and will be lost."}</p>
					</ConfirmDialog>
				)}

				{confirmDelete && activeDetail && (
					<ConfirmDialog
						title={`Delete item ${activeDetail.no}?`}
						confirmLabel={deleting ? "Deleting…" : "Delete"}
						locked={deleting}
						label="confirm-delete-bot-item"
						onCancel={() => setConfirmDelete(false)}
						onConfirm={() => void handleDelete()}
					>
						{sanitize(activeDetail.title)}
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
