/** One open document: its mode's sidebar, controls, and canvas in the workspace frame, with everything the modes share. */
import type {
	AgentChange,
	DocAnchor,
	DocumentSession,
	DocumentSummary,
	DocumentsClient,
	DocumentVersion,
	RevertKept,
} from "@pika/documents";
import { rangeIdsOfAnchor } from "@pika/documents/table";
import {
	Check,
	ChevronDown,
	ChevronLeft,
	Clock,
	Download,
	FolderInput,
	History,
	Link2,
	MessageSquare,
	MoreHorizontal,
	X,
} from "lucide-react";
import {
	type MutableRefObject,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { uiIcon } from "../components/icons";
import { LateFailure } from "../components/LateFailure";
import { Callout, ConfirmDialog, cn, IconButton, Popover, PopoverContent, PopoverTrigger, Pressable, useToast } from "../components/ui";
import { Button } from "../components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { SegmentedControl, SegmentedControlItem } from "../components/ui/segmented-control";
import { usePhoneViewport } from "../lib/phone";
import { settleFieldEntry } from "../lib/useField";
import { tip } from "../nodes/chrome/Tooltips";
import { sanitize } from "../nodes/contract";
import { SIDEBAR_NARROW_PX } from "../nodes/layout";
import { type DocumentLinks, DocumentLinksContext, type TranscriptEdit } from "../nodes/workspace/documentLinks";
import type { SurfaceContextChip } from "../nodes/workspace/surfaceContext";
import { useWorkspaceShellSelector } from "../pages/workspace/WorkspaceContext";
import { ChangeMenu, type ChangePlace, useWaiting } from "./ChangeMenu";
import { proposalMarks } from "./canvas/ProposedMarks";
import { StripBeside, useStripBeside } from "./canvas/Strip";
import { pendingDecision } from "./changeDescription";
import { postDraft } from "./DraftNote";
import { draftsOfSession } from "./drafts";
import { MoveToFolderDialog } from "./FolderDialogs";
import { HistoryDiffView, isLineDiffType } from "./HistoryDiffView";
import { CloudHistoryController, HistoryPanel, versionTitle } from "./HistoryPanel";
import { filterVersionList } from "./historyModel";
import { discardEdits, edits, losesEdits } from "./held";
import {
	addressOf,
	errorText,
	onPlacesChange,
	resolvePlace,
	useDocumentSession,
	useMode,
	usePlaced,
	useSteadyConnection,
	useStore,
	useStorePart,
} from "./hooks";
import type { DocumentAgents, DocumentKeys, DocumentMachines } from "./host";
import { LinksPopover } from "./LinksPopover";
import { folderOf, useFolders, useLinksOf } from "./library";
import type { DocumentMode, ModeExport, ModeHandle, ModeSelection, ModeShell } from "./mode";
import { dropCellDraft, useCellDrafts } from "./modes/table/cells";
import { useComposing } from "./modes/table/composing";
import { Notes, useWide } from "./Notes";
import { isDeleted, LeftAlone, LeftCount, OnlyHere, UnpostedContext, useLeft } from "./OnlyHere";
import { AuthorNamesContext, authorName, useFocusLost } from "./parts";
import { AgentWritesMenu, CloudAsk, CompareViews, RecentDecisions, VersionStepper } from "./ReviewControls";
import { type ModeLoaders, typeInfo } from "./registry";
import { focusAfterChoice, returnFocusTo } from "./returnFocus";
import { CHANGED_STAYS, keptNothing, placesText, revertedText } from "./revertedText";
import { type CommentDraft, NewDocumentComment, SelectionActions } from "./SelectionActions";
import { sessionHolderOf } from "./sessionHolder";
import { ConnectionStatus, PresenceMarks, useOnlyHere } from "./status";
import { hasUnsent, sameAgent, UnsentComments, waitsForOwner } from "./ThreadNote";
import { TitleField } from "./TitleField";
import { downloadBlob } from "./transfer";
import { followUndo } from "./undoneView";
import { useDocumentLinking } from "./useDocumentLinking";
import { useDraftCards } from "./useDraftCards";
import { useProposalQuestion } from "./useProposalQuestion";
import { useReview } from "./useReview";

/** The parts of the frame a document fills. */
export interface DocumentRegions {
	sidebar?: ReactNode;
	title: ReactNode;
	actions?: ReactNode;
	canvas: ReactNode;
	/** Set while the docked agent gives way to a side panel. Closes the panel; false when the agent is back already. */
	showDock?: () => boolean;
}

interface OpenDocumentProps {
	client: DocumentsClient;
	loaders: ModeLoaders;
	id: string;
	agents: DocumentAgents;
	machines?: DocumentMachines;
	keysRef: MutableRefObject<DocumentKeys>;
	/** Whether there is a docked agent, which the owner can close. */
	docked: boolean;
	onClose: () => void;
	/** Opens another document in the place of this one. Without it, links to documents lead nowhere. */
	onOpenDocument?: (id: string) => void;
	/** Shows the documents with a tag. */
	onShowTag?: (tag: string) => void;
	/** Beside something else: the last buttons of the bar, in place of the way back. `close` asks first when edits would be lost. */
	besideActions?: (close: () => void) => ReactNode;
	children: (regions: DocumentRegions) => ReactNode;
}

/** Messages of the server come with and without a full stop. */
const sentence = (text: string): string => (/[.!?。！？]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

interface Notice {
	message: string;
	tone: "info" | "error";
	/** Tells of an export, and is out of date with the next one. */
	ofExport?: boolean;
	noAgent?: boolean;
	undo?: () => void;
	focusUndo?: boolean;
}

/** The decision can arrive before the card disappears. Let the next row
 * take focus if one remains, and never pull focus back from another field. */
function NoticeButtons({ notice, last, dismiss, onLost }: { notice: Notice; last: boolean; dismiss: () => void; onLost: () => void }) {
	const group = useRef<HTMLDivElement>(null);
	const undo = useRef<HTMLButtonElement>(null);
	useFocusLost(group, onLost);
	useLayoutEffect(() => {
		if (notice.focusUndo && last && document.activeElement === document.body) undo.current?.focus({ preventScroll: true });
	}, [notice, last]);
	return (
		<div ref={group} className="contents">
			{notice.undo && (
				<Button
					ref={undo}
					type="button"
					size="sm"
					variant="ghost"
					data-undo-decision=""
					onClick={() => {
						dismiss();
						notice.undo?.();
					}}
				>
					Undo
				</Button>
			)}
			<IconButton type="button" label="Dismiss" size="icon-xs" variant="ghost" className="rounded-xs" onClick={dismiss}>
				<X {...uiIcon()} />
			</IconButton>
		</div>
	);
}

const NOTICE_MS = 6_000;
/**
 * With less than this beside a side panel, the docked agent gives way, unless the view names its own (`canvasMinPx`). The
 * default widths fit a 1440px window. Where notes stand beside the text no panel is open at rest, so this holds for the
 * other views, and for the lists that are asked for.
 */
const CANVAS_MIN_PX = 460;
const MARK_STRIP_PX = 48;
/** In a bar narrower than this, the controls of a mode, whose width the shell does not know, get a row of their own. */
const ONE_BAR_MIN_PX = 900;
/** A bar narrower than this keeps the title and the controls, and says the rest briefly or not at all. */
const TIGHT_BAR_PX = 560;
/** In a bar narrower than this, History, Links and how agents write are in the menu, as on a phone, or nothing is left of the title. */
const FOLDED_BAR_PX = 800;

/** A title longer than this may be cut before the controls of the mode leave the bar. */
const TITLE_KEEPS_PX = 320;
/** The same in a crowded bar: a shorter title moves nothing, but a new row would move the text while an agent edits it. */
const TITLE_KEEPS_CROWDED_PX = 96;

/**
 * Whether the controls of the mode need a row of their own: in a narrow bar, and where the title or "Saved" would be
 * cut beside them. They come back only when the bar is wider than it was then, or the bar would change back and forth.
 */
function useNarrowBar(
	rootRef: RefObject<HTMLElement | null>,
	titleRef: RefObject<HTMLElement | null>,
	renaming: boolean,
	oneBarPx: number,
	unsentInBar: boolean,
	hasCount: boolean,
	compare: boolean,
	name: string,
) {
	const [narrow, setNarrow] = useState(false);
	const cutAt = useRef(0);
	const compactAt = useRef(0);
	const crowdedAt = useRef(0);
	const switchWidth = useRef(0);
	const [compact, setCompact] = useState(false);
	const [crowded, setCrowded] = useState(false);
	const [tight, setTight] = useState(false);
	const [folded, setFolded] = useState(false);
	// A button that takes room only for a while: without it, or with it, the bar is measured anew.
	const controls = JSON.stringify([unsentInBar, compare, name]);
	const measuredWith = useRef(controls);
	useLayoutEffect(() => {
		// The canvas is as wide as the bar over it; both end at the docked agent.
		const canvas = rootRef.current;
		if (!canvas) return;
		if (measuredWith.current !== controls) {
			cutAt.current = compactAt.current = crowdedAt.current = 0;
			measuredWith.current = controls;
		}
		const title = renaming ? null : titleRef.current;
		const saved = title?.parentElement?.querySelector("[data-document-connection='live']");
		const identity = title?.closest("[data-workspace-identity]");
		const measure = () => {
			const { width } = canvas.getBoundingClientRect();
			const nowTight = width > 0 && width < TIGHT_BAR_PX;
			const nowFolded = width > 0 && width < FOLDED_BAR_PX;
			// A toolbar that fits below the usual width takes the room of those who are here and of a long title.
			if (!hasCount || width > crowdedAt.current) crowdedAt.current = 0;
			const nowCrowded = (oneBarPx > 0 && width >= oneBarPx && width < ONE_BAR_MIN_PX) || (width > 0 && width <= crowdedAt.current);
			setTight(nowTight);
			setFolded(nowFolded);
			setCrowded(nowCrowded);
			// What is cut can be told only when the bar is drawn for its width; this runs again then.
			if (nowTight !== tight || nowFolded !== folded || nowCrowded !== crowded) return;
			const shown = identity?.parentElement?.querySelector("[data-compare-view]")?.parentElement;
			if (shown) switchWidth.current = shown.getBoundingClientRect().width;
			const cut =
				(title && title.clientWidth < Math.min(title.scrollWidth, crowded ? TITLE_KEEPS_CROWDED_PX : TITLE_KEEPS_PX)) ||
				(saved && !tight && saved.clientWidth < saved.scrollWidth);
			// "Saved" that is only read aloud stands at the start of the bar, not behind the title.
			const usedTo = Math.max(...[title, saved].map((part) => part?.getBoundingClientRect().right ?? 0));
			// Give up the comparison switch before moving the mode controls to another row.
			if (cut && compare && !compact) compactAt.current = Math.max(compactAt.current, width);
			// A count can take space from the title and presence, never a new
			// row beneath the pointer. Saved stays whole in the brief layout.
			else if (cut && hasCount && !narrow && width >= Math.max(oneBarPx, TIGHT_BAR_PX)) {
				crowdedAt.current = width;
				if (!crowded) {
					setCrowded(true);
					return;
				}
			} else if (cut) cutAt.current = Math.max(cutAt.current, width);
			// Presence and a short-lived status can release space without a window resize.
			else if (
				compact &&
				!narrow &&
				identity &&
				saved &&
				switchWidth.current &&
				identity.getBoundingClientRect().right - usedTo >= switchWidth.current + 8
			)
				compactAt.current = 0;
			setCompact(compare && width > 0 && (width <= compactAt.current || width < oneBarPx));
			setNarrow(width > 0 && (width < oneBarPx || width <= cutAt.current));
		};
		measure();
		const observer = new ResizeObserver(measure);
		for (const element of [canvas, title, saved, identity]) if (element) observer.observe(element);
		return () => observer.disconnect();
	}, [renaming, rootRef, titleRef, oneBarPx, controls, hasCount, compare, compact, narrow, tight, folded, crowded]);
	return { narrowBar: narrow, compact, tight, folded, crowded };
}

/** The canvas area already excludes the strip, History and the dock.
 * It includes the margin itself, so folding it cannot change the answer. */
function useCompactMargin(root: RefObject<HTMLElement | null>, minimum: number) {
	const [tight, setTight] = useState(false);
	useLayoutEffect(() => {
		const area = root.current?.querySelector("[data-document-canvas-area]");
		if (!area) return;
		const measure = () => setTight(area.clientWidth > 0 && area.clientWidth < minimum + 260);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(area);
		return () => observer.disconnect();
	}, [root, minimum]);
	return tight;
}

/** A control of the bar that says a number. */
const BAR_PILL =
	"inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-sm px-2 text-meta font-medium whitespace-nowrap tnum";
const PRESSED = "bg-active text-ink";

const backButton = (onClose: () => void, phone = false) =>
	phone ? (
		<IconButton
			type="button"
			label="All documents"
			variant="ghost"
			className="size-11 shrink-0 rounded-sm text-ink max-sm:size-11"
			onClick={onClose}
			{...tip("All documents")}
			data-close-document=""
		>
			<ChevronLeft {...uiIcon()} />
		</IconButton>
	) : (
		<span className="flex shrink-0 items-center gap-1.5 text-subtle">
			<Button
				type="button"
				size="sm"
				variant="ghost"
				className="-ml-1.5 px-1.5"
				aria-label="All documents"
				onClick={onClose}
				{...tip("All documents")}
				data-close-document=""
			>
				<ChevronLeft {...uiIcon(14)} />
				Documents
			</Button>
			<span aria-hidden="true" className="text-meta">
				/
			</span>
		</span>
	);

const onResize = (listener: () => void) => {
	window.addEventListener("resize", listener);
	return () => window.removeEventListener("resize", listener);
};
/** The title then needs the room of the way back, which the sidebar shows as well. */
const useNarrowWindow = (): boolean => useSyncExternalStore(onResize, () => window.innerWidth <= SIDEBAR_NARROW_PX);

const BAR_LINE = <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-line" />;

/** An edit in a transcript and the change it made have the same words, but their times come from two clocks. */
const SAME_EDIT_MS = 2 * 60_000;
/** Direct-mode edits apply immediately without right-margin review cards or topbar approval counts. */
const NO_DIRECT_CHANGES: readonly AgentChange[] = [];

const VERB_PREFIX = /^(?:Added|Changed|Deleted|Edited|Formatted|Inserted|Made|Moved|Removed|Renamed|Replaced|Rewrote|Updated)\s+/;

function directEditMessage(fresh: readonly AgentChange[], targets: DocumentAgents["targets"]): string {
	const first = fresh[0]!;
	const who = authorName(first.author, targets);
	if (fresh.length > 1) {
		const sameAuthor = fresh.every((c) => authorName(c.author, targets) === who);
		return sentence(sameAuthor ? `${who} edited ${fresh.length} places` : `Agents made ${fresh.length} edits`);
	}
	const summary = sanitize(first.summary).trim();
	if (!summary) return `${who} edited the document.`;
	if (VERB_PREFIX.test(summary)) return sentence(`${who} ${summary[0]!.toLowerCase()}${summary.slice(1)}`);
	return sentence(`${who} edited the document: ${summary}`);
}

export function OpenDocument(props: OpenDocumentProps) {
	const session = useDocumentSession(props.client, props.id);
	const { onClose, besideActions } = props;
	if (!session)
		return props.children({ title: !besideActions && backButton(onClose), actions: besideActions?.(onClose), canvas: <Waiting /> });
	return <SessionView key={props.id} {...props} session={session} />;
}

function Waiting() {
	return (
		<p role="status" className="p-8 text-ui text-muted" data-document-loading="">
			Opening…
		</p>
	);
}

function SessionView({ session, ...props }: OpenDocumentProps & { session: DocumentSession }) {
	const summary = useStore(session.summary);
	const connection = useSteadyConnection(session);
	const mode = useMode(props.loaders, summary?.type);
	const { onClose, besideActions, children } = props;
	if (!summary || mode.state !== "ready") {
		const withLeft = (words: ReactNode) => (
			<UnpostedContext.Provider value={draftsOfSession(session)}>
				<LeftAlone session={session} problem={words} />
			</UnpostedContext.Provider>
		);
		const problem =
			!summary && connection.state === "rejected"
				? (connection.error?.message ?? "The server refused the document.")
				: mode.state === "failed"
					? mode.error
					: undefined;
		return children({
			title: (
				<>
					{!besideActions && backButton(onClose)}
					{summary && <span className="truncate text-ui font-medium text-ink">{sanitize(summary.title)}</span>}
				</>
			),
			actions: besideActions?.(onClose),
			canvas:
				problem !== undefined && mode.state === "failed" && mode.reason ? (
					<div className="p-5" data-document-problem="">
						<LateFailure name="This type of document" reason={mode.reason} onRetry={mode.retry} />
					</div>
				) : problem !== undefined ? (
					<div className="p-8" role="alert" data-document-problem="">
						{withLeft(
							<Callout tone="red" title="The document could not be opened">
								{problem}
								{mode.state === "failed" && (
									<Button type="button" size="sm" variant="outline" className="ml-2" onClick={mode.retry}>
										Try again
									</Button>
								)}
							</Callout>,
						)}
					</div>
				) : !summary && connection.state === "offline" ? (
					<div className="p-8" role="status">
						{withLeft(
							<Callout tone="yellow" title="Offline">
								This document is not stored on this device. It opens when the connection is back.
							</Callout>,
						)}
					</div>
				) : (
					<Waiting />
				),
		});
	}
	return <DocumentView {...props} session={session} summary={summary} mode={mode.value} />;
}

function DocumentView({
	client,
	session,
	summary,
	mode,
	agents,
	machines,
	keysRef,
	docked: hasDock,
	onClose,
	onOpenDocument,
	onShowTag,
	besideActions,
	children,
}: OpenDocumentProps & { session: DocumentSession; summary: DocumentSummary; mode: DocumentMode }) {
	const connection = useSteadyConnection(session);
	const threads = useStore(session.threads);
	const changes = useStore(session.changes);
	const rejected = connection.state === "rejected";
	const isGone = isDeleted(connection);
	// Then what is written stands in the list, once an input method has ended in the field.
	const composing = useComposing(isGone);
	const hasFields = !isGone || composing;
	const textDrafts = useCellDrafts(session.holder);
	/** Those that this device could not store, once nobody can write them any more. */
	const lostDrafts = isGone ? textDrafts.filter(({ unkept }) => unkept) : [];
	const hasUnpersistedUpdates = useStorePart(session.connection, (now) => now.unsavedUpdates > 0 && !now.persistedLocally);
	const losesText = hasUnpersistedUpdates || lostDrafts.length > 0;
	const { links: documentLinking, chooser: linkChooser } = useDocumentLinking({
		client,
		open: onOpenDocument,
		folderForNew: () => folderOf(client, summary.id),
	});
	const [linksOpen, setLinksOpen] = useState(false);
	const [moving, setMoving] = useState(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [historyAnchor, setHistoryAnchor] = useState<HTMLElement | null>(null);
	const historyPanelRef = useRef<HTMLDivElement>(null);
	const linksPanelRef = useRef<HTMLDivElement>(null);
	const menuButton = useRef<HTMLButtonElement>(null);
	const commentsButtonRef = useRef<HTMLButtonElement>(null);
	// Only the opening snapshot and explicit actions choose the column.
	// Direct-mode pending changes never open the right margin; only open threads and Review proposals do.
	// A later remote change (even on reconnect) can add a mark, never width.
	const [notesHidden, setNotesHidden] = useState<boolean>();
	/** A source view has no margin: what has no mark in its text is found in this list, opened from the bar. */
	const [commentsListOpen, setCommentsListOpen] = useState(false);
	const [commentsListHost, setCommentsListHost] = useState<HTMLDivElement | null>(null);
	const [openedWithCards, setOpenedWithCards] = useState<boolean | undefined>(() => {
		if (session.openedWithCards === undefined) return undefined;
		if (!session.openedWithCards) return false;
		if (
			session.threads.get().some((t) => t.status === "open") ||
			session.review?.entries.get().some(({ edit }) => edit.status === "open") ||
			!session.changes.get().some((c) => c.status === "pending")
		) {
			return true;
		}
		return undefined;
	});
	useLayoutEffect(() => {
		if (openedWithCards !== undefined || connection.state === "connecting") return;
		const hasOpenThread = threads.some((t) => t.status === "open");
		const hasOpenProposal = () => !!session.review?.entries.get().some(({ edit }) => edit.status === "open");
		const hasPendingDirect = changes.some((c) => c.status === "pending");
		if (hasOpenThread || hasOpenProposal() || (Boolean(session.openedWithCards) && !hasPendingDirect)) {
			setOpenedWithCards(true);
			return;
		}
		if (!session.openedWithCards || !session.review) {
			setOpenedWithCards(false);
			return;
		}
		// `session.openedWithCards` was true alongside a pending Direct change; allow initial
		// proposal frames queued right after `FRAME_UPDATE` to settle before concluding false.
		let settled = false;
		const finish = (value: boolean) => {
			if (settled) return;
			settled = true;
			stop();
			setOpenedWithCards(value);
		};
		const stop = session.review.entries.subscribe(() => {
			if (hasOpenProposal()) finish(true);
		});
		queueMicrotask(() => finish(hasOpenProposal()));
		return () => {
			settled = true;
			stop();
		};
	}, [openedWithCards, session, connection.state, threads, changes]);
	const [margin, setMargin] = useState<HTMLDivElement | null>(null);
	const [activeThread, setActiveThread] = useState<string | null>(null);
	const [activeChange, setActiveChange] = useState<string | null>(null);
	/** Hover over slides/diagram words highlights the mark without becoming the explicit selection. */
	const [hoverChange, setHoverChange] = useState<string | null>(null);
	const [hoverThread, setHoverThread] = useState<string | null>(null);
	const [selection, setSelection] = useState<ModeSelection | null>(null);
	const [draft, setDraft] = useState<CommentDraft | null>(null);
	/** The place just commented on. It stays selected, but its text is not covered again until something else is. */
	const [commented, setCommented] = useState<string>();
	const drafts = draftsOfSession(session);
	const draftList = useStore(drafts.shape);
	/** A text that was not posted opens the column as the other cards do (also when loaded asynchronously from IDB). */
	const [openedWithDrafts, setOpenedWithDrafts] = useState(() => drafts.all.get().length > 0);
	useLayoutEffect(() => {
		if (!openedWithDrafts && draftList.length > 0 && notesHidden === undefined) setOpenedWithDrafts(true);
	}, [openedWithDrafts, draftList.length, notesHidden]);
	const openedWithAny = openedWithCards || openedWithDrafts;
	const [layoutRevision, setLayoutRevision] = useState(0);
	const [presenting, setPresenting] = useState(false);
	const [renaming, setRenaming] = useState(false);
	const [notice, setNotice] = useState<Notice | null>(null);
	const [closing, setClosing] = useState(false);
	const [preview, setPreview] = useState<{ version: DocumentVersion; session: DocumentSession } | null>(null);
	/** The version asked for last. It is ahead of `preview` while it loads. */
	const [wanted, setWanted] = useState<string>();
	/** Set while the shell itself selects a place, which then is not covered with the actions of a selection. */
	const revealing = useRef(false);
	const [historyRevision, setHistoryRevision] = useState(0);
	const [history] = useState(() => new CloudHistoryController(session));
	const [restoring, setRestoring] = useState(false);
	const [confirmRestore, setConfirmRestore] = useState(false);
	const [historyView, setHistoryView] = useState<"diff" | "preview">("diff");
	const toast = useToast();
	const handles = useRef<ModeHandle[]>([]);
	/** The live view, as state: the notes have to move when another view takes its place. Never the view of an old version. */
	const [liveView, setLiveView] = useState<ModeHandle>();
	const liveViewRef = useRef(liveView);
	liveViewRef.current = liveView;
	const commentsListHandle = useMemo(
		() => (liveView && commentsListHost ? { ...liveView, notesHost: commentsListHost } : undefined),
		[liveView, commentsListHost],
	);
	const rootRef = useRef<HTMLDivElement>(null);
	const stripRef = useRef<HTMLDivElement>(null);
	const titleRef = useRef<HTMLButtonElement>(null);
	const nextChange = useRef<HTMLButtonElement>(null);
	const title = sanitize(summary.title) || "Untitled";
	const info = typeInfo(summary.type);

	useEffect(() => {
		history.setSession(session);
	}, [history, session]);
	useEffect(
		() => () => {
			history.cancel();
		},
		[history],
	);
	const historyFallen = changes.reduce((sum, c) => sum + (c.fallen?.length ?? 0), 0);
	const historyListRevision = historyRevision + historyFallen;
	const lastHistoryRevision = useRef(historyListRevision);
	useEffect(() => {
		if (lastHistoryRevision.current === historyListRevision) return;
		lastHistoryRevision.current = historyListRevision;
		void history.revalidate();
	}, [history, historyListRevision]);
	const historyState = useSyncExternalStore(history.subscribe, history.getSnapshot);
	const notify = useCallback((message: string, tone: Notice["tone"], undo?: () => void, focusUndo = false) => {
		const next: Notice = { message, tone, ...(undo && { undo, focusUndo }) };
		setNotice(next);
		return () => setNotice((now) => (now === next ? null : now));
	}, []);
	const notifyQuiet = useCallback((message: string, undo?: () => void) => {
		const next: Notice = { message, tone: "info", ...(undo && { undo, focusUndo: false }) };
		setNotice((now) => (now?.tone === "error" ? now : next));
	}, []);
	const openHistory = useCallback(() => {
		setHistoryAnchor(menuButton.current);
		setHistoryOpen(true);
	}, []);
	const closeHistory = useCallback(() => {
		setHistoryOpen(false);
		setHistoryAnchor(null);
	}, []);
	const onHistoryOpenChange = useCallback((next: boolean) => {
		setHistoryOpen(next);
		if (!next) setHistoryAnchor(null);
	}, []);
	useEffect(() => {
		// An error stays until it is dismissed.
		if (notice?.tone !== "info" || notice.noAgent) return;
		const timer = setTimeout(() => setNotice(null), notice.undo ? 2 * NOTICE_MS : NOTICE_MS);
		return () => clearTimeout(timer);
	}, [notice]);

	/** Proposals that the owner opened again, until their places are known. */
	const [reopened, setReopened] = useState<{ ids: readonly string[]; isFree: () => boolean; done: () => void }>();
	const watchUndo = useCallback(
		(known?: readonly DocAnchor[]) =>
			followUndo(
				{
					session,
					mode,
					handle: () => liveViewRef.current,
					openProposals: (ids, isFree, done) =>
						setReopened((prev) => {
							prev?.done();
							return { ids, isFree, done };
						}),
				},
				known,
			),
		[session, mode],
	);
	const proposals = useReview(session, mode.module, summary.agentWrites, notify, watchUndo);
	const comparing = !!(preview || proposals.preview);
	const comparingPlaces = !!proposals.preview && mode.module.type !== "table" && !!mode.module.reviewPlaces;
	const [highlight, highlightPlace] = useState<string>();
	const [navigation, navigate] = useState<{ id: string; key?: string }>();
	const focusedPart = navigation?.id === activeChange ? navigation?.key : undefined;
	const liveHandle = () => handles.current.at(-1);
	// Where the focus would be lost with what had it, the canvas takes it: on opening, after a rename, around a version.
	useEffect(() => {
		void preview;
		if (!renaming && document.activeElement === document.body) liveHandle()?.focus();
	}, [preview, renaming]);
	const revealRequest = useRef(0);
	const reveal = async (anchor: DocAnchor, focus = true) => {
		const mine = ++revealRequest.current;
		const handle = liveHandle();
		// The answer to an earlier request, or of a canvas that is gone, says nothing about what the owner looks at now.
		const superseded = () => mine !== revealRequest.current || handle !== liveHandle();
		try {
			let answer: boolean | Promise<boolean> | undefined;
			// Only for what is selected within the call: a selection the owner makes while a place is asked for is their own.
			revealing.current = notesView !== undefined;
			try {
				answer = handle?.reveal(anchor, focus);
			} finally {
				revealing.current = false;
			}
			if ((await answer) === false && !superseded()) notify("This place is no longer in the document.", "info");
		} catch (error) {
			if (!superseded()) notify(`The place could not be shown: ${errorText(error)}`, "error");
		}
	};

	const openThreads = useMemo(() => threads.filter((thread) => thread.status === "open"), [threads]);
	const placedThreads = usePlaced(session, mode, threads);
	// Direct-mode edits apply immediately with zero right-margin review cards and no topbar approval pill;
	// only Review proposals and comments belong in the margin column and ChangeMenu.
	const places = useWaiting(session, mode, NO_DIRECT_CHANGES, proposals.groups, liveView, layoutRevision);
	const waiting = useMemo(() => places.filter((item) => "edit" in item || pendingDecision(item.change)), [places]);
	const cards = useMemo(() => places.filter((item) => !item.awaitingLayout), [places]);
	const phone = usePhoneViewport();
	const agentOpen = useWorkspaceShellSelector((state) => state.layout.companionOpen) && hasDock && !phone;
	const compactMargin = useCompactMargin(rootRef, liveView?.canvasMinPx ?? CANVAS_MIN_PX);
	const narrowViewport = useSyncExternalStore(onResize, () => window.innerWidth <= 1280);
	// Source editors (LaTeX / Typst) draw marks inline and open their note as an anchored popover: no strip or margin.
	const anchored = !!liveView?.anchoredNotes;
	const splitStrip = !anchored && !!liveView?.notesHost && liveView.noteSide === "right";
	const folded = anchored ? false : splitStrip || narrowViewport || compactMargin;
	const rich = !!liveView?.notesHost && !liveView.notePlace;
	/** The place an anchor is at now, or its own data once it is gone: two anchors on the same text agree. */
	const placeKey = (anchor: DocAnchor): string => {
		const key = addressOf(session, mode, anchor) ?? JSON.stringify(anchor.data);
		// A range begins at a cell, and what was written about it is not about that cell alone. Its order can have changed.
		const range = rangeIdsOfAnchor(anchor);
		return range ? JSON.stringify([key, range.rowIds?.toSorted(), range.columnIds?.toSorted()]) : key;
	};
	const placedDrafts = useDraftCards({ drafts, session, mode, threads, state: connection.state, writing: draft?.anchor, placeKey });
	// A comparison has no fields to write in, and what is left of a deleted document is listed.
	const draftCards = comparing || isGone ? [] : placedDrafts;
	const available = (!comparing || comparingPlaces) && !presenting;
	const column = notesHidden === undefined ? openedWithAny : !notesHidden;
	const expanded = !rich && !folded && column;
	const hasCards = draftCards.length > 0 || openThreads.length > 0 || cards.length > 0;
	const commentsShown = available && (!notesHidden || (!rich && !folded)) && (hasCards || (column && threads.length > 0));
	const pressed = rich || folded ? commentsShown : expanded;
	const hasNotes = threads.length > 0 || cards.length > 0 || draftCards.length > 0;
	const commentsPressed = anchored ? commentsListOpen : pressed;
	const listAvailable = anchored && hasNotes && !comparing && !presenting;
	useEffect(() => {
		if (!listAvailable) setCommentsListOpen(false);
	}, [listAvailable]);
	// While it is open the list alone shows the active note, and closing it must not leave one open at its words.
	const showCommentsList = (next: boolean, thread: string | null = null) => {
		setCommentsListOpen(next);
		setActiveThread(thread);
		setActiveChange(null);
	};
	// Keep an existing narrow strip. On an empty canvas new marks float
	// over the edge, even when the window is too narrow to expand them.
	const overlay = !rich && (folded ? !openedWithAny : !column);
	// A source editor has a narrow margin that travels with its lines. Full
	// cards and views without a margin get a scrollable column beside the canvas.
	const separate = anchored ? false : !liveView?.notesHost || (!!liveView.notePlace && !folded);
	const notesView = useMemo(() => {
		if (!commentsShown || !liveView) return;
		if (!separate) return liveView;
		return margin ? { ...liveView, notesHost: margin } : undefined;
	}, [commentsShown, liveView, separate, margin]);
	const measuredWide = useWide(notesView?.notesHost);
	const notesWide = splitStrip ? false : separate ? expanded : measuredWide;
	const summaries = useMemo(() => new Map(proposals.entries.map(({ edit }) => [edit.id, edit.summary])), [proposals.entries]);
	const unsentThreads = useMemo(() => openThreads.filter(hasUnsent), [openThreads]);
	const unsentInBar = !(commentsShown && notesWide) && !rejected && unsentThreads.length > 0;
	const reserveMargin = available && !!liveView && !rich && !overlay && !notesHidden;
	const notesVisible = (commentsShown || reserveMargin) && !separate;

	// Live Direct-mode agent edits surface a calm, undoable notice without right-margin review cards.
	// Pre-existing changes on initial document open are recorded silently so opening a document never spams a toast.
	const seenRef = useRef<{ session: DocumentSession; changes: Set<string>; fallen: Set<string> } | null>(null);
	const directNoticeRef = useRef({ targets: agents.targets, comparing, rejected });
	directNoticeRef.current = { targets: agents.targets, comparing, rejected };
	const revertDirectChanges = useCallback(
		async (targets: readonly AgentChange[]) => {
			const revertible = targets.filter((c) => c.revertible);
			if (!revertible.length) return;
			const view = watchUndo();
			const undone: AgentChange[] = [];
			const failures: string[] = [];
			let lastKept: RevertKept | undefined;
			let left = false;
			try {
				for (const item of [...revertible].reverse()) {
					const result = await (view ?? session).revertChange(item.id);
					if (result.ok) {
						undone.push(item);
						lastKept = result.kept;
						left ||= !result.kept || !keptNothing(result.kept);
					} else {
						failures.push(result.detail);
					}
				}
				view?.show();
				if (!undone.length) {
					notify(`Not reverted. ${failures[0] ?? "The change could not be undone."}`, "error");
					return;
				}
				const redo = session.undoRevertChange
					? () => {
							void (async () => {
								const redoFailures: string[] = [];
								try {
									for (const item of [...undone].reverse()) {
										const res = await session.undoRevertChange!(item.id);
										if (!res.ok) redoFailures.push(res.detail);
									}
									if (redoFailures.length) notify(`Could not undo revert: ${redoFailures[0]}`, "error");
									else notify(undone.length === 1 ? "Reapplied the edit." : `Reapplied ${undone.length} edits.`, "info");
								} catch (error) {
									notify(`Could not undo revert: ${errorText(error)}`, "error");
								}
							})();
						}
					: undefined;
				if (failures.length) {
					notify(`Reverted ${undone.length}. ${failures[0]}`, "error", redo);
				} else if (session.table) {
					const text = undone.length === 1 ? revertedText(lastKept) : `Reverted ${undone.length}.${left ? ` ${CHANGED_STAYS}` : ""}`;
					notify(text, "info", redo);
				} else {
					notify(
						(undone.length === 1 ? "Undid the edit." : `Undid ${undone.length} edits.`) + placesText(view?.places, undone.length),
						"info",
						redo,
					);
				}
			} catch (error) {
				notify(`The change was not reverted: ${errorText(error)}`, "error");
			}
		},
		[notify, session, watchUndo],
	);
	useEffect(() => {
		if (connection.state === "connecting") return;
		if (seenRef.current?.session !== session) {
			seenRef.current = {
				session,
				changes: new Set(changes.map((c) => c.id)),
				fallen: new Set(changes.flatMap((c) => (c.fallen ?? []).map((f) => f.id))),
			};
			return;
		}
		const { changes: seen, fallen: seenFallen } = seenRef.current;
		const fresh = changes.filter((c) => !seen.has(c.id) && c.status === "pending" && !c.accepted);
		const freshFallen = changes.flatMap((c) => c.fallen ?? []).filter((f) => !seenFallen.has(f.id));
		for (const c of changes) {
			seen.add(c.id);
			for (const f of c.fallen ?? []) seenFallen.add(f.id);
		}
		const { targets, comparing: isComparing, rejected: isRejected } = directNoticeRef.current;
		if (isRejected || isComparing) return;
		if (fresh.length > 0) {
			const base = directEditMessage(fresh, targets);
			const message = freshFallen.length > 0 ? `${base} Your words from a deleted place were kept in History.` : base;
			const undo = fresh.some((c) => c.revertible) ? () => void revertDirectChanges(fresh) : undefined;
			notifyQuiet(message, undo);
		} else if (freshFallen.length > 0) {
			notifyQuiet("Your words from a deleted place were kept in History.");
		}
	}, [changes, connection.state, notifyQuiet, revertDirectChanges, session]);

	// A refused decision disappears again; say why. A refused comment is listed.
	const refusal = rejected ? undefined : connection.error;
	useEffect(() => {
		if (refusal) notify(`The server refused a change: ${refusal.message}`, "error");
	}, [notify, refusal]);

	// Edits move the text without a scroll or a resize; what floats at a place has to follow.
	const floating = Boolean(selection || draft);
	useEffect(() => {
		if (!floating) return;
		let frame = 0;
		const onUpdate = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => setLayoutRevision((n) => n + 1));
		};
		const stop = onPlacesChange(session, onUpdate);
		return () => {
			cancelAnimationFrame(frame);
			stop();
		};
	}, [floating, session]);

	// --- The agent -------------------------------------------------------------------------------------------

	const chipFor = useCallback(
		(anchors: readonly DocAnchor[], label: string, quote: string, image?: ModeSelection["image"], tracked = false): SurfaceContextChip => {
			const addresses = anchors.flatMap((anchor) => addressOf(session, mode, anchor) ?? []);
			return {
				id: `document:${summary.id}:${addresses.join(" ")}`,
				kind: "document-selection",
				label: label ? `${title} · ${sanitize(label)}` : title,
				...(quote ? { snippet: quote } : {}),
				...(image ? { image } : {}),
				document: { id: summary.id, title: summary.title, type: summary.type, anchors: addresses },
				...(tracked ? { tracked: true } : {}),
				...(title ? { documentTitle: title } : {}),
				dismissible: true,
			};
		},
		[mode, session, summary.id, summary.title, summary.type, title],
	);
	const selectionChip = useCallback(
		(picked: ModeSelection) =>
			chipFor(
				[picked.anchor, ...(picked.more ?? [])],
				picked.label,
				picked.about ? `${picked.about}\n\n${picked.quote}` : picked.quote,
				picked.image,
			),
		[chipFor],
	);

	// The chip in the docked composer follows the selection, and names the document while nothing is selected.
	const { track } = agents;
	const tracked = useMemo(
		() => (selection ? { ...selectionChip(selection), tracked: true } : chipFor([], "", "", undefined, true)),
		[chipFor, selection, selectionChip],
	);
	const trackedRef = useRef(tracked);
	trackedRef.current = tracked;
	const trackedKey = `${tracked.id}\n${tracked.label}\n${tracked.snippet ?? ""}`;
	useEffect(() => {
		void trackedKey;
		const timer = setTimeout(() => track(comparing ? null : trackedRef.current), 120);
		return () => clearTimeout(timer);
	}, [comparing, track, trackedKey]);
	useEffect(() => () => track(null), [track]);

	// The agent that had worked on the document last is the one to talk to about it. Decided on opening: an edit that
	// arrives later must not replace the agent the owner is writing to.
	const lastAgent = summary.lastAgent;
	const [openedWith] = useState(lastAgent);
	const docked = useRef(false);
	useEffect(() => {
		if (docked.current || !openedWith) return;
		const target = agents.targets.find(({ ref }) => sameAgent(ref, openedWith));
		if (!target) return;
		docked.current = true;
		if (target.id !== agents.activeId && target.disabledReason === undefined) agents.select(target.id);
	}, [agents, openedWith]);

	const { foldedWidth, setUnfolded } = useStripBeside(agentOpen);
	const marginWidth = (commentsShown || reserveMargin) && separate ? (expanded ? 260 : MARK_STRIP_PX) : 0;
	const [marginTop, setMarginTop] = useState(0);
	useLayoutEffect(() => {
		const area = overlay ? liveView?.noteArea : undefined;
		const host = margin?.parentElement;
		if (!area || !host) {
			setMarginTop(0);
			return;
		}
		const measure = () => setMarginTop(Math.max(0, Math.round(area.getBoundingClientRect().top - host.getBoundingClientRect().top)));
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(host);
		observer.observe(area);
		return () => observer.disconnect();
	}, [overlay, liveView?.noteArea, margin]);
	const noAgent = () => setNotice({ message: "No agent is online.", tone: "info", noAgent: true });
	useEffect(() => {
		if (hasDock) setNotice((now) => (now?.noAgent ? null : now));
	}, [hasDock]);
	const ask: DocumentAgents["ask"] = (chip, prompt) => {
		// A chip pinned without a composer would silently turn up in another
		// conversation later. Leave the selection and the canvas as they are.
		if (!hasDock) return noAgent();
		agents.ask(chip, prompt);
	};
	const questions = useProposalQuestion(agents, chipFor, ask, notify, noAgent);
	const proposalActions = {
		highlight: highlightPlace,
		highlighted: highlight ?? focusedPart,
		navigation,
		busy: proposals.busy || rejected,
		decide: proposals.decide,
		ask: questions.askAbout,
	};

	// --- What the canvas and its marks do ----------------------------------------------------------------------

	const draftAt = (anchor: DocAnchor) => {
		const key = placeKey(anchor);
		return drafts.all.get().findLast((item) => item.kind === "new" && placeKey(item.anchor) === key);
	};
	const startComment = (): boolean => {
		if (!selection || rejected || comparing || presenting) return false;
		setNotesHidden(false);
		setDraft({ anchor: selection.anchor, label: selection.label, quote: selection.quote, rect: selection.rect });
		return true;
	};
	const askAboutSelection = (): boolean => {
		if (!selection || comparing || presenting) return false;
		ask(selectionChip(selection));
		return true;
	};
	useEffect(() => {
		keysRef.current = { comment: startComment, askAgent: askAboutSelection, showAgent: () => false };
	});
	useEffect(
		() => () => {
			keysRef.current = {};
		},
		[keysRef],
	);

	const actionsRef = useRef({ ask, chipFor, askAbout: questions.askAbout, startComment, askAboutSelection });
	actionsRef.current = { ask, chipFor, askAbout: questions.askAbout, startComment, askAboutSelection };
	const actions = useMemo(
		() => ({
			setSelection: (next: ModeSelection | null) => {
				if (!next) setCommented(undefined);
				else if (revealing.current) setCommented(JSON.stringify(next.anchor.data));
				setSelection(next);
			},
			activateThread: (id: string | null) => {
				setNotesHidden(false);
				setActiveChange(null);
				setActiveThread(id);
			},
			activateChange: (id: string | null) => {
				if (id) {
					setActiveThread(null);
					setNotesHidden(false);
				}
				setActiveChange(id);
			},
			showHistory: () => openHistory(),
			bind: (handle: ModeHandle) => {
				handles.current.push(handle);
				setLiveView(handle);
				return () => {
					handles.current = handles.current.filter((item) => item !== handle);
					setLiveView((now) => (now === handle ? undefined : now));
				};
			},
			notify,
			askAgent: ({ prompt, anchor, quote }: Parameters<ModeShell["askAgent"]>[0]) =>
				actionsRef.current.ask(anchor ? actionsRef.current.chipFor([anchor], anchor.label, quote ?? anchor.quote) : null, prompt),
			layoutChanged: () => setLayoutRevision((n) => n + 1),
			setPresenting,
		}),
		[notify, openHistory],
	);

	const { groups, busy, decide, setShow } = proposals;
	const inlineReview = useMemo<ModeShell["review"]>(
		() =>
			proposals.enabled
				? {
						groups,
						actions: {
							busy: busy || rejected,
							async decide(action, items, keyboard) {
								const complete = await decide(action, items, keyboard);
								if (!complete) setNotesHidden(false);
								return complete;
							},
							ask: (...args) => actionsRef.current.askAbout(...args),
						},
						show: () => {
							setSelection(null);
							setDraft(null);
							setShow(true);
						},
					}
				: undefined,
		[proposals.enabled, groups, busy, decide, rejected, setShow],
	);
	const threadMarks = useMemo(
		() =>
			openThreads.map((thread) => ({
				id: thread.id,
				anchor: thread.anchor,
				active: thread.id === activeThread || thread.id === hoverThread,
				waiting: waitsForOwner(thread),
			})),
		[openThreads, activeThread, hoverThread],
	);
	const proposedMarks = useMemo(
		() =>
			mode.module.type === "table" || mode.module.reviewPlaces
				? proposalMarks(groups, activeChange, highlight ?? focusedPart, hoverChange)
				: [],
		[mode.module, groups, activeChange, highlight, focusedPart, hoverChange],
	);
	const [onlyChanged, setOnlyChanged] = useState(false);
	const tableFilter = mode.module.type === "table" && proposedMarks.some((m) => m.anchor.kind !== "table.column");
	useEffect(() => {
		if (!tableFilter) setOnlyChanged(false);
	}, [tableFilter]);
	const notesEdge = overlay && separate && marginWidth > 0 ? marginWidth : 0;
	const shell = useMemo<ModeShell>(
		() => ({
			...actions,
			...(machines ? { machines } : {}),
			...(documentLinking && { links: documentLinking }),
			...(rejected ? {} : { startComment: () => void actionsRef.current.startComment() }),
			askAboutSelection: () => void actionsRef.current.askAboutSelection(),
			readOnly: rejected,
			threads: threadMarks,
			notesVisible,
			notesOverlay: overlay,
			...(notesEdge > 0 && { notesEdge }),
			changes: proposedMarks,
			pending: NO_DIRECT_CHANGES,
			...(inlineReview && { review: inlineReview }),
			...(tableFilter && onlyChanged && { showAllRows: () => setOnlyChanged(false) }),
			highlightPlace,
			activeChange,
		}),
		[
			actions,
			activeChange,
			threadMarks,
			machines,
			documentLinking,
			notesVisible,
			overlay,
			notesEdge,
			rejected,
			inlineReview,
			proposedMarks,
			tableFilter,
			onlyChanged,
		],
	);
	// A selection in an old version is no place in the document: nothing can be commented on or asked about there.
	const previewShell = useMemo<ModeShell>(
		() => ({
			...actions,
			...(machines ? { machines } : {}),
			...(documentLinking && { links: documentLinking }),
			setSelection: () => {},
			// It takes the focus and reveals places, but gets no notes.
			bind: (handle: ModeHandle) => {
				if (comparingPlaces) return actions.bind(handle);
				handles.current.push(handle);
				return () => {
					handles.current = handles.current.filter((item) => item !== handle);
				};
			},
			readOnly: true,
			threads: [],
			changes: comparingPlaces ? proposedMarks : [],
			highlightPlace,
			pending: [],
			activeChange: null,
		}),
		[actions, machines, documentLinking, comparingPlaces, proposedMarks],
	);

	const { awareness } = session;
	useEffect(() => {
		awareness.setLocalStateField("anchor", selection?.anchor ?? null);
	}, [awareness, selection]);

	// --- History -----------------------------------------------------------------------------------------------

	const previewRequest = useRef(0);
	const sessionRef = useRef(session);
	sessionRef.current = session;
	const closePreview = useCallback(() => {
		previewRequest.current += 1;
		setPreview(null);
		setWanted(undefined);
		setConfirmRestore(false);
	}, []);
	// A version that arrives after the document was closed must be closed too.
	useEffect(
		() => () => {
			previewRequest.current += 1;
		},
		[],
	);
	useEffect(() => () => preview?.session.close(), [preview]);
	// A live edit while the restore confirmation stands makes the confirmed snapshot stale; ask again.
	useEffect(() => {
		if (!confirmRestore) return;
		const invalidate = () => setConfirmRestore(false);
		session.doc.on("update", invalidate);
		return () => {
			session.doc.off("update", invalidate);
		};
	}, [confirmRestore, session.doc]);
	// Its rows were on the server, and it would stand over what is left on this device.
	const isEmptied = isGone && mode.rejected !== undefined;
	useEffect(() => {
		if (isEmptied) closePreview();
	}, [isEmptied, closePreview]);
	const openVersionFor = async (version: DocumentVersion, mine: number, sessionAtStart: DocumentSession) => {
		proposals.setShow(false);
		setWanted(version.id);
		try {
			const old = await sessionAtStart.openVersion(version.id);
			if (mine !== previewRequest.current || sessionRef.current !== sessionAtStart || sessionRef.current.id !== sessionAtStart.id) {
				return old.close();
			}
			setSelection(null);
			setDraft(null);
			setPreview({ version, session: old });
			setHistoryView(isLineDiffType(summary.type) ? "diff" : "preview");
			setConfirmRestore(false);
		} catch (error) {
			if (mine !== previewRequest.current || sessionRef.current !== sessionAtStart) return;
			setWanted(preview?.version.id);
			notify(`The version could not be opened: ${errorText(error)}`, "error");
		}
	};
	const showVersion = async (version: DocumentVersion | null) => {
		if (!version) return closePreview();
		const mine = ++previewRequest.current;
		await openVersionFor(version, mine, session);
	};
	const restore = async (version: DocumentVersion) => {
		setRestoring(true);
		try {
			await session.restoreVersion(version.id);
			closePreview();
			setHistoryRevision((n) => n + 1);
			toast.show(`Restored version from ${versionTitle(version)}`);
		} catch (error) {
			notify(`The version was not restored: ${errorText(error)}`, "error");
		} finally {
			setRestoring(false);
			setConfirmRestore(false);
		}
	};
	const historyNameOf = (author: Parameters<typeof authorName>[0]) => authorName(author, agents.targets);
	const historyFiltered = filterVersionList(historyState.versions ?? [], {
		namedOnly: historyState.namedOnly,
		query: historyState.searchQuery,
		nameOf: historyNameOf,
		changes,
	});
	const previewAt = preview ? historyFiltered.findIndex((version) => version.id === preview.version.id) : -1;
	const olderVersion = previewAt >= 0 ? historyFiltered[previewAt + 1] : undefined;
	const newerVersion = previewAt >= 0 ? historyFiltered[previewAt - 1] : undefined;
	const olderDisabled = !preview || previewAt < 0 || (!olderVersion && (!historyState.next || historyState.loadingMore));
	const newerDisabled = !preview || previewAt < 0 || !newerVersion;
	const stepHistory = async (direction: 1 | -1) => {
		if (!preview) return;
		const mine = ++previewRequest.current;
		const sessionAtStart = session;
		const docIdAtStart = session.id;
		const stillCurrent = () =>
			mine === previewRequest.current && sessionRef.current === sessionAtStart && sessionRef.current.id === docIdAtStart;
		const listNow = () => {
			const now = history.getSnapshot();
			return filterVersionList(now.versions ?? [], {
				namedOnly: now.namedOnly,
				query: now.searchQuery,
				nameOf: historyNameOf,
				changes,
			});
		};
		const list = listNow();
		const at = list.findIndex((version) => version.id === preview.version.id);
		if (at < 0) return;
		let target: DocumentVersion | undefined = list[at + direction];
		if (!target && direction === 1) {
			const now = history.getSnapshot();
			if (now.next && !now.loadingMore) {
				const loaded = await history.loadMore();
				if (!stillCurrent()) return;
				if (loaded) {
					const after = listNow();
					const nextAt = after.findIndex((version) => version.id === preview.version.id);
					target = nextAt >= 0 ? after[nextAt + 1] : undefined;
				}
			}
		}
		if (!stillCurrent() || !target) return;
		closeHistory();
		await openVersionFor(target, mine, sessionAtStart);
	};

	const proposalCount = preview
		? 0
		: proposals.groups.reduce((total, group) => group.edits.reduce((n, edit) => n + (edit.parts?.length ?? 1), total), 0);
	const output =
		proposalCount && mode.module.type !== "table"
			? { current: session, count: proposalCount, openProposed: proposals.openProposed }
			: undefined;
	const proposedFormats = output ? mode.exports?.filter((format) => !format.needsOpen) : undefined;
	const runExport = async (format: ModeExport, proposed = false) => {
		setNotice((now) => (now?.ofExport ? null : now));
		let copy: DocumentSession | undefined;
		try {
			if (proposed) copy = proposals.openProposed();
			const file = await format.run({
				session: copy ?? preview?.session ?? session,
				shell: copy || preview ? previewShell : shell,
				displayed: shown.session,
			});
			if (file) downloadBlob(file.blob, file.filename);
		} catch (error) {
			setNotice({ message: `The export failed: ${errorText(error)}`, tone: "error", ofExport: true });
		} finally {
			copy?.close();
		}
	};
	const { title: titleNow } = summary;
	useEffect(() => settleFieldEntry(sessionHolderOf(session), "title", titleNow, "title"), [session, titleNow]);
	// Case A19: if the document is deleted elsewhere while renaming, leave the field once any IME composition ends so the title moves into "Only here".
	useEffect(() => {
		if (isGone && !composing) setRenaming(false);
	}, [isGone, composing]);

	const shown = proposals.preview
		? { session: proposals.preview.session, shell: previewShell }
		: preview
			? { session: preview.session, shell: previewShell }
			: { session, shell };
	// The comparison is a separate, read-only document. Follow it both
	// ways, before an explicit place chosen on a card takes precedence.
	const reviewSession = proposals.preview?.session ?? session;
	const previousReview = useRef(reviewSession);
	useLayoutEffect(() => {
		const previous = previousReview.current;
		previousReview.current = reviewSession;
		if (previous !== reviewSession && previous.id === reviewSession.id) mode.followReview?.(previous, reviewSession);
	}, [mode, reviewSession]);
	const [jump, setJump] = useState<{ anchor: DocAnchor; preview: boolean; previous: ModeHandle | undefined }>();
	useEffect(() => {
		if (!jump || !liveView || jump.previous === liveView || jump.preview !== comparingPlaces) return;
		setJump(undefined);
		void liveView.reveal(jump.anchor, false);
	}, [jump, comparingPlaces, liveView]);
	const goToCard = (item: ChangePlace) => {
		setNotesHidden(false);
		actions.activateChange(item.id);
		if ("edit" in item && mode.module.type !== "table" && mode.module.reviewPlaces && item.anchor) {
			// Slides and pages keep a ghost. A removed diagram shape would
			// obscure its replacement, so lead to its page in Proposed.
			if (comparingPlaces && mode.module.type === "diagram" && item.edit.kind === "deleted" && item.anchor.kind === "element") {
				void reveal({ ...item.anchor, kind: "page" }, false);
				return;
			}
			const inPreview = comparingPlaces || (item.edit.state === "open" && item.edit.kind === "inserted");
			if (inPreview !== comparingPlaces) {
				setJump({ anchor: item.anchor, preview: inPreview, previous: liveView });
				setShow(inPreview);
			} else void reveal(item.anchor, false);
			return;
		}
		// A virtualised row might have scrolled away since the last layout.
		const anchors = "change" in item ? item.change.anchors : [];
		const available =
			item.anchor && resolvePlace(session, mode, item.anchor)?.state !== "detached"
				? item.anchor
				: anchors.find((anchor) => resolvePlace(session, mode, anchor)?.state !== "detached");
		if (available) void reveal(available, false);
		else if (anchors.length) notify("What this change touched is no longer in the document.", "info");
		else if (mode.module.type !== "table" && "edit" in item && item.edit.state === "open")
			notify("Compare the proposed document to see this place.", "info");
	};
	// One card may own many independent decisions. Keep the card id
	// for the stack, and a stable place key for the cursor within it.
	const stops = useMemo(
		() =>
			waiting.flatMap((item): ChangePlace[] => {
				if (!("edit" in item)) {
					if (comparingPlaces) return [];
					if (!item.group || item.group.length <= 1) return [item];
					return item.group.map((member) => ({
						...item,
						change: member,
						...(member.anchors[0] && { anchor: member.anchors[0] }),
					}));
				}
				if (!item.edit.parts?.length) return [item];
				return item.edit.parts.map((part) => ({
					...item,
					edit: { ...item.edit, ...part, state: part.why ? ("outdated" as const) : ("open" as const) },
					...(part.anchor && { anchor: part.anchor }),
				}));
			}),
		[waiting, comparingPlaces],
	);
	const keyOfStop = (item: ChangePlace) =>
		"edit" in item && "key" in item.edit && typeof item.edit.key === "string"
			? item.edit.key
			: "change" in item && item.group && item.group.length > 1
				? item.change.id
				: undefined;
	const goToChange = (item: ChangePlace) => {
		const key = keyOfStop(item);
		navigate({ id: item.id, ...(key && { key }) });
		highlightPlace(undefined);
		const revealId = "change" in item ? item.change.id : item.id;
		if (item.inline && liveView?.revealChange?.(revealId)) {
			setNotesHidden(false);
			actions.activateChange(item.id);
		} else goToCard(item);
	};
	// A history snapshot and a text-only comparison must return to the
	// editor to reveal a place. A canvas comparison can reveal it directly.
	const [requested, setRequested] = useState<ChangePlace>();
	useEffect(() => {
		if (!requested || (comparing && !comparingPlaces) || !liveView) return;
		const item = stops.find((item) => item.id === requested.id && keyOfStop(item) === keyOfStop(requested));
		if (item?.awaitingLayout) return;
		setRequested(undefined);
		if (item) goToChange(item);
	});
	useEffect(() => {
		if (!reopened) return;
		const isOpen = (id: string) => session.review?.entries.get().some(({ edit }) => edit.id === id && edit.status === "open");
		const left = reopened.ids.filter(isOpen);
		const found = stops.filter((item) => left.includes(item.id));
		// They come in with the next look at the proposals, and a text draws them after that.
		const isWaiting = left.some((id) => !found.some((item) => item.id === id)) || found.some((item) => item.awaitingLayout);
		if (isWaiting && reopened.isFree()) return;
		reopened.done();
		setReopened(undefined);
		if (found[0] && reopened.isFree() && (!comparing || comparingPlaces)) goToChange(found[0]);
	});
	useEffect(() => () => reopened?.done(), [reopened]);
	const previousStop = useRef<{ id: string; index: number } | undefined>(undefined);
	const index = stops.findIndex((item) => item.id === activeChange && (!focusedPart || keyOfStop(item) === focusedPart));
	useLayoutEffect(() => {
		if (!activeChange) previousStop.current = undefined;
		else if (index >= 0) previousStop.current = { id: activeChange, index };
	}, [index, activeChange]);
	const review = (step = 1, origin?: string) => {
		if (!stops.length) return;
		const previous = previousStop.current;
		const at = origin && origin !== activeChange ? stops.findIndex((item) => item.id === origin) : index;
		const start = at >= 0 ? at + step : ((previous?.id === activeChange ? previous?.index : 0) ?? 0) + (step < 0 ? -1 : 0);
		const next = stops[(start + stops.length) % stops.length];
		if (!next) return;
		if (historyOpen) closeHistory();
		if ((comparing && !comparingPlaces) || next.awaitingLayout) {
			closePreview();
			proposals.setShow(false);
			setRequested(next);
		} else goToChange(next);
	};
	const { Sidebar, Strip, Canvas, Toolbar, StatusLine, SelectionTools, MenuItems } = mode;
	const narrowWindow = useNarrowWindow();
	const sidebarShown = useWorkspaceShellSelector((state) => state.layout.railOpen);

	// --- The places of the docked conversation -----------------------------------------------------------------

	const dockedSession = agents.targets.find((target) => target.id === agents.activeId)?.ref.sessionId;
	const changeOf = ({ summary: words, at }: TranscriptEdit): { change: AgentChange; anchor: DocAnchor; label: string } | undefined => {
		const [change] = session.changes
			.get()
			.filter(
				({ author, summary, createdAt }) =>
					author.agent.sessionId === dockedSession && summary === words && Math.abs(createdAt - at) < SAME_EDIT_MS,
			)
			.sort((a, b) => Math.abs(a.createdAt - at) - Math.abs(b.createdAt - at));
		const places = (change?.anchors ?? []).map((anchor) => ({ anchor, place: resolvePlace(session, mode, anchor) }));
		// A place that is not known yet is worth a try: the mode asks for it.
		const found = places.find(({ place }) => place?.state === "attached") ?? places.find(({ place }) => place === undefined);
		if (found)
			return {
				change: change!,
				anchor: found.anchor,
				label: sanitize(found.place?.state === "attached" ? found.place.label : found.anchor.label),
			};
		return undefined;
	};
	const linksRef = useRef({ changeOf, reveal });
	linksRef.current = { changeOf, reveal };
	const links = useMemo<DocumentLinks>(
		() => ({
			id: summary.id,
			title,
			subscribe: (listener) => session.changes.subscribe(listener),
			placeOf: (edit) => linksRef.current.changeOf(edit)?.label,
			open: (edit) => {
				const found = linksRef.current.changeOf(edit);
				if (!found) return notify("This place is no longer in the document.", "info");
				void linksRef.current.reveal(found.anchor);
			},
		}),
		[notify, session, summary.id, title],
	);
	const compare = mode.module.type !== "table" && !preview && proposals.enabled && (proposals.count > 0 || !!proposals.preview);
	const oneBarPx = mode.smallToolbar ? 0 : (mode.toolbarMinPx ?? ONE_BAR_MIN_PX);
	// The owner's unsent-comments action still gets its own room when
	// they close the column. Incoming review counts stay on the same row.
	const hasCount = waiting.length > 0 || (openThreads.length > 0 && (!unsentInBar || notesHidden !== true));
	const bar = useNarrowBar(rootRef, titleRef, renaming, oneBarPx, unsentInBar, hasCount, compare, title);
	const { narrowBar, compact, tight, crowded } = bar;
	const inMenu = phone || bar.folded;
	const showDocument = (show: boolean) => {
		closePreview();
		setSelection(null);
		setDraft(null);
		proposals.setShow(show);
	};
	const skipped = proposals.preview?.skipped;
	useEffect(() => {
		if (skipped === undefined) return;
		return notify("Read-only preview." + (skipped ? " " + skipped + " left out due to conflicting edits." : ""), "info");
	}, [skipped, notify]);
	const menuTo = useRef<"button" | "canvas" | "history" | "links">("button");
	const toCanvas = () => {
		menuTo.current = "canvas";
		focusAfterChoice(() => liveHandle()?.focus());
	};
	const showOnlyHere = () => {
		const list = rootRef.current?.querySelector<HTMLElement>("[data-only-here]");
		if (!list) {
			// An old version or a comparison is on screen, and has none of it.
			closePreview();
			proposals.setShow(false);
			return liveHandle()?.focus();
		}
		list.scrollIntoView({ block: "nearest" });
		list.focus({ preventScroll: true });
	};
	/** The menu gives the focus to its button, or to where its item asked for. */
	const afterMenu = () => {
		const to = menuTo.current;
		menuTo.current = "button";
		return returnFocusTo(() => {
			if (to === "canvas") liveHandle()?.focus();
			else {
				const target = { button: menuButton, history: historyPanelRef, links: linksPanelRef }[to];
				target.current?.focus({ preventScroll: true });
			}
		})();
	};
	/** With the pointer one goes on writing beside the history; with the keyboard one goes into it. */
	const chooseHistory = (event: { detail: number }) => {
		if (historyOpen) closeHistory();
		else openHistory();
		if (historyOpen || event.detail > 0) toCanvas();
		else menuTo.current = "history";
	};
	/** With the keyboard one goes into the links. With the pointer the text is left alone: on a phone its keyboard would cover them. */
	const chooseLinks = (event: { detail: number }) => {
		setLinksOpen(true);
		if (event.detail === 0) menuTo.current = "links";
	};
	const part = (label: string, node: ReactNode) => (
		<ErrorBoundary
			label={label}
			resetKey={shown.session}
			fallback={({ error, reset }) => <PartFailed label={label} error={error} reset={reset} />}
		>
			{node}
		</ErrorBoundary>
	);
	const exportItem = (format: ModeExport, proposed: boolean) => (
		<DropdownMenuItem
			key={format.id}
			onClick={() => {
				toCanvas();
				void runExport(format, proposed);
			}}
			data-export-document={proposed ? undefined : format.id}
			data-export-proposed={proposed ? format.id : undefined}
		>
			<DropdownMenuIcon>
				<Download {...uiIcon()} />
			</DropdownMenuIcon>
			{proposed ? format.label : "Export as " + format.label}
		</DropdownMenuItem>
	);
	// A version diff replaces the canvas and its source: neither the mode controls nor the status line belong to it.
	const diffOnly = Boolean(preview && isLineDiffType(summary.type) && historyView === "diff");
	const toolbar = Toolbar && !diffOnly ? part("the document controls", <Toolbar {...shown} {...(output && { output })} />) : undefined;
	const statusLine = StatusLine && !diffOnly ? part("the document status", <StatusLine {...shown} />) : undefined;
	const close = () => (losesText ? setClosing(true) : onClose());
	const regions = children({
		...(Sidebar && {
			sidebar: (
				<>
					<div className="flex h-7 shrink-0 items-center gap-1 pr-2 pl-4 mt-2">
						<h2 className="min-w-0 flex-1 truncate text-meta text-subtle">{info?.sidebarHeading}</h2>
					</div>
					<div className="flex min-h-0 flex-1 flex-col" data-document-sidebar={summary.type}>
						{part("the document sidebar", <Sidebar {...shown} />)}
					</div>
				</>
			),
		}),
		title: (
			<>
				{/* It also asks before edits are lost, which the sidebar does not. */}
				{!besideActions && (phone || !(narrowWindow && sidebarShown) || losesText) && backButton(close, phone)}
				{renaming ? (
					<TitleField
						holder={sessionHolderOf(session)}
						outbox={session.outbox}
						of="title"
						what="Title of the document"
						initial={summary.title}
						label="Document title"
						className="max-w-[320px]"
						save={(name, began) => client.rename(summary.id, name!, { expectedTitle: began })}
						onEnd={() => setRenaming(false)}
						onLost={(message) => notify(message, "error")}
					/>
				) : (
					<Pressable
						ref={titleRef}
						type="button"
						onClick={() => setRenaming(true)}
						disabled={rejected}
						aria-label={`Rename ${title}`}
						className={cn(
							"min-w-0 truncate rounded-sm px-1 py-1 text-ui font-medium text-ink not-disabled:hover:bg-hover",
							phone ? "min-h-11 flex-1 text-left" : "shrink",
						)}
						data-document-title=""
					>
						{title}
					</Pressable>
				)}
				<ConnectionStatus session={session} onShow={showOnlyHere} brief={phone || tight} whole={phone || crowded} />
			</>
		),
		actions: (
			<>
				{!phone && !tight && !crowded && (
					<PresenceMarks session={session} agents={agents} onFollow={(entry) => entry.anchor && void reveal(entry.anchor)} />
				)}
				{!inMenu && proposals.enabled && summary.agentWrites && (
					<AgentWritesMenu
						onShow={compare && compact ? showDocument : undefined}
						mode={summary.agentWrites}
						review={proposals}
						disabled={rejected || connection.state !== "live"}
					/>
				)}
				{!phone && compare && !compact && <CompareViews review={proposals} onShow={showDocument} />}
				{!phone && (
					<ChangeMenu
						{...(tableFilter && { onlyChanged, setOnlyChanged })}
						brief={tight || crowded}
						nextRef={nextChange}
						items={waiting}
						activeId={activeChange}
						review={proposals}
						session={session}
						disabled={rejected || comparing}
						onNext={() => review()}
						notify={notify}
					/>
				)}
				<Button
					ref={commentsButtonRef}
					type="button"
					size="sm"
					variant="ghost"
					className={cn(BAR_PILL, "max-sm:h-11 max-sm:min-w-11", commentsPressed && PRESSED)}
					aria-label={openThreads.length > 0 ? `Comments (${openThreads.length})` : "Comments"}
					aria-pressed={commentsPressed}
					disabled={comparing}
					onClick={() => {
						if (!commentsPressed && !hasNotes) notify("Select a place in the document to add a comment.", "info");
						if (anchored) return showCommentsList(!commentsListOpen && hasNotes);
						setNotesHidden(pressed);
						setActiveThread(null);
						setActiveChange(null);
					}}
					{...tip(commentsPressed ? "Hide comments and change cards" : "Show comments and change cards")}
					data-document-panel-toggle="comments"
				>
					<MessageSquare {...uiIcon(14)} />
					{openThreads.length > 0 && openThreads.length}
				</Button>
				{anchored && (
					<Popover
						open={commentsListOpen}
						onOpenChange={(next, { event }) => {
							// The buttons that open it close it themselves.
							const at = event.target instanceof Element ? event.target : null;
							if (!next && at?.closest("[data-document-panel-toggle='comments'],[data-unsent-comments]")) return;
							showCommentsList(next);
						}}
					>
						<PopoverContent
							anchor={commentsButtonRef}
							align="end"
							className="max-h-[min(560px,var(--available-height))] w-[320px] max-w-(--available-width) p-2"
							aria-label="Comments and changes"
							initialFocus={false}
							finalFocus={returnFocusTo(() => liveHandle()?.focus())}
							data-document-comments-list=""
						>
							<div ref={setCommentsListHost} />
							{commentsListHandle && (
								<Notes
									handle={commentsListHandle}
									flow
									wide
									showResolved
									threads={placedThreads}
									changes={cards}
									allChanges={changes}
									{...(!isGone && { drafts })}
									draftCards={draftCards}
									summaries={summaries}
									activeChange={activeChange}
									activeThread={activeThread}
									readOnly={rejected}
									revision={layoutRevision}
									session={session}
									agents={agents}
									lastAgent={lastAgent}
									navigation={navigation}
									proposalActions={proposalActions}
									onThread={(id) => {
										// A comment with a mark in the text goes on there. The others have only this list.
										const found = placedThreads.find(({ item }) => item.id === id);
										if (found?.item.status === "open" && found.place?.state === "attached") setCommentsListOpen(false);
										if (id) actions.activateThread(id);
										else setActiveThread(null);
									}}
									onChange={actions.activateChange}
									onShowChange={(item) => {
										setCommentsListOpen(false);
										goToChange(item);
									}}
									onReveal={(anchor) => void reveal(anchor, false)}
									onHistory={actions.showHistory}
									onChangeFocusLost={() => liveHandle()?.focus()}
									notify={notify}
								/>
							)}
						</PopoverContent>
					</Popover>
				)}
				{!phone &&
					(unsentInBar ? (
						<UnsentComments
							brief={tight || crowded}
							session={session}
							threads={unsentThreads}
							agents={agents}
							lastAgent={lastAgent}
							notify={notify}
							onFocusLost={() => liveHandle()?.focus()}
							list={
								anchored
									? {
											open: commentsListOpen,
											toggle: () => showCommentsList(!commentsListOpen, commentsListOpen ? null : (unsentThreads.at(-1)?.id ?? null)),
										}
									: undefined
							}
						/>
					) : (
						BAR_LINE
					))}
				{!phone && !narrowBar && toolbar}
				{!inMenu && (
					<PopoverTrigger
						render={
							<IconButton
								type="button"
								label="History"
								size="icon-sm"
								variant="ghost"
								{...tip("History")}
								className="data-popup-open:bg-active data-popup-open:text-ink"
								data-history-trigger=""
							/>
						}
						onClick={() => setHistoryAnchor(null)}
					>
						<Clock {...uiIcon()} />
					</PopoverTrigger>
				)}
				{documentLinking && (
					<LinksPopover
						key={summary.id}
						client={client}
						id={summary.id}
						links={documentLinking}
						onShowTag={onShowTag}
						open={linksOpen}
						onOpenChange={setLinksOpen}
						anchor={inMenu ? menuButton : undefined}
						panelRef={linksPanelRef}
						finalFocus={returnFocusTo(() => liveHandle()?.focus())}
					/>
				)}
				<DropdownMenu>
					<DropdownMenuTrigger
						ref={menuButton}
						aria-label="More"
						{...tip("More")}
						data-document-menu=""
						render={<Button type="button" variant="ghost" size="icon-sm" className="max-sm:size-11" />}
					>
						<MoreHorizontal {...uiIcon()} />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="min-w-[200px]" finalFocus={afterMenu}>
						{inMenu && proposals.enabled && summary.agentWrites && (
							<>
								<DropdownMenuGroup>
									<DropdownMenuLabel>Agent edits</DropdownMenuLabel>
									{(["direct", "review"] as const).map((choice) => (
										<DropdownMenuItem
											key={choice}
											data-set-writes={choice}
											disabled={rejected || connection.state !== "live" || proposals.busy}
											onClick={() => {
												if (choice !== summary.agentWrites) proposals.setMode(choice);
											}}
										>
											<DropdownMenuIcon />
											<span className="flex-1">{choice === "direct" ? "Direct" : "Review"}</span>
											{summary.agentWrites === choice && <Check {...uiIcon(14)} />}
										</DropdownMenuItem>
									))}
									{compare &&
										(phone || compact) &&
										(["Current", "Proposed"] as const).map((name) => {
											const shownView = proposals.preview ? "Proposed" : "Current";
											return (
												<DropdownMenuItem
													key={name}
													data-compare-view={name}
													disabled={!proposals.count && name === "Proposed"}
													onClick={() => showDocument(name === "Proposed")}
												>
													<DropdownMenuIcon />
													<span className="flex-1">{name}</span>
													{shownView === name && <Check {...uiIcon(14)} />}
												</DropdownMenuItem>
											);
										})}
								</DropdownMenuGroup>
								<DropdownMenuSeparator />
							</>
						)}
						{phone && waiting.length > 0 && (
							<>
								<DropdownMenuItem disabled={rejected || comparing} onClick={() => review()}>
									<DropdownMenuIcon />
									Review waiting changes ({waiting.length})
								</DropdownMenuItem>
								<DropdownMenuSeparator />
							</>
						)}
						{MenuItems && part("the document menu", <MenuItems {...shown} {...(output && { output })} toCanvas={toCanvas} />)}
						<DropdownMenuItem onClick={chooseHistory} data-document-panel-toggle="history">
							<DropdownMenuIcon>
								<History {...uiIcon()} />
							</DropdownMenuIcon>
							{historyOpen ? "Close history" : "History"}
						</DropdownMenuItem>
						{inMenu && documentLinking && (
							<DropdownMenuItem onClick={chooseLinks} data-document-links-item="">
								<DropdownMenuIcon>
									<Link2 {...uiIcon()} />
								</DropdownMenuIcon>
								Links
							</DropdownMenuItem>
						)}
						<MoveItem client={client} onMove={() => setMoving(true)} />
						{mode.exports && mode.exports.length > 0 && <DropdownMenuSeparator />}
						{proposalCount > 0 && (
							<DropdownMenuGroup>
								<DropdownMenuLabel data-export-version="">
									Current version, without {proposalCount} {proposalCount === 1 ? "proposal" : "proposals"}
								</DropdownMenuLabel>
								{mode.exports?.map((format) => exportItem(format, false))}
							</DropdownMenuGroup>
						)}
						{!proposalCount && mode.exports?.map((format) => exportItem(format, false))}
						{!!proposedFormats?.length && (
							<DropdownMenuSub>
								<DropdownMenuSubTrigger data-export-options="">
									<DropdownMenuIcon />
									Export as proposed
								</DropdownMenuSubTrigger>
								<DropdownMenuSubContent>{proposedFormats.map((format) => exportItem(format, true))}</DropdownMenuSubContent>
							</DropdownMenuSub>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
				<PopoverContent
					anchor={historyAnchor ?? undefined}
					side="bottom"
					align="end"
					sideOffset={6}
					initialFocus={(openType) => (openType === "keyboard" ? historyPanelRef.current : false)}
					finalFocus={returnFocusTo(() => liveHandle()?.focus())}
					className="surface-popover flex max-h-[min(440px,var(--available-height,440px))] w-[min(320px,calc(100vw-24px))] flex-col p-0"
					data-history-popover=""
				>
					<div
						ref={historyPanelRef}
						tabIndex={-1}
						aria-label="History"
						className="flex min-h-0 flex-1 flex-col outline-none"
						data-history-panel=""
					>
						<HistoryPanel
							session={session}
							controller={history}
							revision={historyListRevision}
							shownId={wanted}
							readOnly={rejected}
							onShow={(version) => {
								closeHistory();
								void showVersion(version);
							}}
							notify={notify}
							changes={changes}
						>
							<RecentDecisions review={proposals} changes={changes} disabled={rejected || comparing} />
						</HistoryPanel>
					</div>
				</PopoverContent>
				{besideActions?.(close)}
			</>
		),
		canvas: (
			<>
				{!phone && narrowBar && toolbar && (
					<div className="flex h-11 shrink-0 items-center overflow-x-auto border-b border-line px-2" data-document-toolbar-row="">
						{toolbar}
					</div>
				)}
				<div ref={rootRef} className="@container relative flex min-h-0 min-w-0 flex-1 max-sm:flex-col">
					{Strip && (
						<div ref={stripRef} className="flex max-w-2/5 shrink-0 max-sm:contents" data-document-strip={summary.type}>
							<StripBeside value={{ agentOpen, fold: !!foldedWidth, setUnfolded }}>
								{!presenting && part("the strip beside the canvas", <Strip {...shown} />)}
							</StripBeside>
						</div>
					)}
					<div
						className="group/canvas @container relative flex min-h-0 min-w-0 flex-1 flex-col"
						data-document-canvas-area=""
						data-note-edge={overlay && separate ? MARK_STRIP_PX : undefined}
						onKeyDownCapture={(event) => {
							if (
								!event.altKey ||
								event.ctrlKey ||
								event.metaKey ||
								event.shiftKey ||
								event.nativeEvent.isComposing ||
								(event.key !== "ArrowDown" && event.key !== "ArrowUp")
							)
								return;
							if (!(event.target instanceof Element)) return;
							// Tab may have reached a different card from the one last activated.
							const source = event.target.closest<HTMLElement>("[data-note-card], [data-change-mark]");
							const origin = source?.dataset.changeMark ?? source?.dataset.noteCard?.match(/^change:(.+)$/)?.[1];
							if (!origin) return;
							event.preventDefault();
							event.stopPropagation();
							review(event.key === "ArrowDown" ? 1 : -1, origin);
						}}
					>
						{rejected && (
							<div className="shrink-0 px-3 pt-2" role="alert" data-document-rejected="">
								{mode.rejected?.(session) ?? (
									<Callout tone="red" title="This document can no longer be edited here">
										{sentence(connection.error?.message ?? "The server refused it")} You can still read and export what is on this device.
										{isGone && <KeptEdits session={session} />}
									</Callout>
								)}
							</div>
						)}
						{/* A table lists the rest itself. */}
						{!presenting && !comparing && (
							<OnlyHere
								session={session}
								fieldsOnly={mode.module.type === "table"}
								readOnly={rejected}
								onEmpty={() => liveHandle()?.focus()}
							/>
						)}
						{preview && (
							<div
								className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-soft px-4 py-1.5"
								data-version-preview={preview.version.id}
							>
								<VersionStepper
									olderDisabled={olderDisabled}
									newerDisabled={newerDisabled}
									onOlder={() => void stepHistory(1)}
									onNewer={() => void stepHistory(-1)}
								>
									<PopoverTrigger
										render={
											<Button
												type="button"
												size="sm"
												variant="ghost"
												className="min-w-0 flex-1 justify-start gap-1 px-1.5 text-muted"
												data-version-picker=""
											/>
										}
										onClick={() => setHistoryAnchor(null)}
									>
										<span className="min-w-0 truncate">
											Version: <span className="font-medium text-ink">{versionTitle(preview.version)}</span>
										</span>
										<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" />
									</PopoverTrigger>
								</VersionStepper>
								{isLineDiffType(summary.type) && (
									<SegmentedControl
										label="Version view"
										value={historyView}
										onChange={setHistoryView}
										size="sm"
										variant="quiet"
										data-history-view-toggle=""
									>
										<SegmentedControlItem value="diff" size="sm" data-history-view="diff">
											Changes from this version
										</SegmentedControlItem>
										<SegmentedControlItem value="preview" size="sm" data-history-view="preview">
											Preview snapshot
										</SegmentedControlItem>
									</SegmentedControl>
								)}
								<Button type="button" size="sm" variant="ghost" onClick={closePreview} data-close-version="">
									Back to current
								</Button>
								{(!isLineDiffType(summary.type) || historyView === "preview") && (
									<Button
										type="button"
										size="sm"
										variant="primary"
										disabled={restoring || rejected || wanted !== preview.version.id}
										onClick={() => setConfirmRestore(true)}
										data-restore-version=""
									>
										{restoring ? "Restoring…" : "Restore this version"}
									</Button>
								)}
							</div>
						)}
						<div className="relative flex min-h-0 min-w-0 flex-1">
							{/* Shortcuts pressed in here reach the canvas before the app (`useKeyDispatch`). */}
							{preview && isLineDiffType(summary.type) && historyView === "diff" ? (
								<div className="relative flex min-h-0 min-w-0 flex-1 flex-col" data-document-diff="">
									{part(
										"the version changes",
										<HistoryDiffView
											oldDoc={preview.session.doc}
											currentDoc={session.doc}
											type={summary.type}
											versionTitle={versionTitle(preview.version)}
											readOnly={rejected}
											restoring={restoring || wanted !== preview.version.id}
											onRestore={() => setConfirmRestore(true)}
										/>,
									)}
								</div>
							) : (
								<div className="relative flex min-h-0 min-w-0 flex-1 flex-col" data-document-canvas={summary.type}>
									{part(
										"the document",
										<Canvas
											key={proposals.preview ? "proposal-" + proposals.preview.generation : (preview?.version.id ?? "live")}
											{...shown}
										/>,
									)}
								</div>
							)}
							{marginWidth > 0 && (
								<div
									data-document-margin=""
									style={{ width: marginWidth, ...(overlay && marginTop > 0 ? { top: marginTop } : {}) }}
									data-overlay={overlay ? "" : undefined}
									className={cn(
										"max-w-2/5 shrink-0 overflow-y-auto px-2 py-3",
										overlay && "pointer-events-none absolute inset-y-0 right-0 z-10 [&_button]:pointer-events-auto",
									)}
									ref={setMargin}
								/>
							)}
						</div>
						{questions.question && hasFields && !presenting && (
							<CloudAsk
								key={questions.question.edit.id}
								drafts={drafts}
								session={session}
								question={questions.question}
								readOnly={rejected}
								onClose={questions.close}
								notify={notify}
							/>
						)}
						{notesView && !commentsListOpen && (
							<Notes
								key={notesHidden === true ? "closed" : "shown"}
								handle={notesView}
								anchored={anchored}
								threads={comparingPlaces ? [] : placedThreads}
								changes={comparingPlaces ? cards.filter((c) => "edit" in c) : cards}
								allChanges={changes}
								{...(!isGone && { drafts })}
								draftCards={draftCards.filter(
									({ item }) => item.draft.kind !== "ask" || item.draft.proposalId !== questions.question?.edit.id,
								)}
								flow={separate}
								wide={notesWide}
								overlay={overlay}
								activeChange={activeChange}
								summaries={summaries}
								navigation={navigation}
								proposalActions={proposalActions}
								onChange={actions.activateChange}
								onHoverChange={setHoverChange}
								onHoverThread={setHoverThread}
								onOpenMark={() => {
									if (liveView?.wordsHost) setSelection(null);
								}}
								onHistory={actions.showHistory}
								onShowChange={goToChange}
								onChangeFocusLost={() => (nextChange.current ? nextChange.current.focus({ preventScroll: true }) : liveHandle()?.focus())}
								revision={layoutRevision}
								session={session}
								agents={agents}
								lastAgent={lastAgent}
								activeThread={activeThread}
								readOnly={rejected}
								onThread={(id) => (id ? actions.activateThread(id) : setActiveThread(null))}
								onReveal={reveal}
								notify={notify}
							/>
						)}
						{!presenting && draft && hasFields && (
							<NewDocumentComment
								key={JSON.stringify(draft.anchor.data)}
								draft={draft}
								revision={layoutRevision}
								drafts={drafts}
								known={draftAt(draft.anchor)}
								readOnly={rejected}
								onPost={(text, write) => {
									postDraft(session, text, write);
									setDraft(null);
									setCommented(JSON.stringify(draft.anchor.data));
									actions.activateThread(text.threadId);
									liveHandle()?.focus();
								}}
								onCancel={() => {
									setDraft(null);
									liveHandle()?.focus();
								}}
							/>
						)}
						{!presenting &&
							!draft &&
							!comparing &&
							selection &&
							!selection.quiet &&
							!selection.ownActions &&
							JSON.stringify(selection.anchor.data) !== commented && (
								<SelectionActions
									selection={selection}
									revision={layoutRevision}
									canComment={!rejected}
									onComment={startComment}
									onAsk={askAboutSelection}
									{...(SelectionTools
										? { tools: part("the formatting", <SelectionTools {...shown} />), onLeave: () => liveHandle()?.focus() }
										: {})}
								/>
							)}
						{moving && <MoveThisDocument client={client} id={summary.id} title={summary.title} onClose={() => setMoving(false)} />}
						{linkChooser}
						{preview && confirmRestore && (
							<ConfirmDialog
								title="Restore this version?"
								confirmLabel="Restore this version"
								busy={restoring}
								locked={restoring}
								label="restore-version"
								onCancel={() => setConfirmRestore(false)}
								onConfirm={() => void restore(preview.version)}
							>
								Restoring writes a new revision with the content of {versionTitle(preview.version)}. Your current version stays in the
								history, and the restore can be undone by restoring it.
							</ConfirmDialog>
						)}
						{closing && (
							<ConfirmDialog
								title="Close without saving?"
								confirmLabel="Close and lose edits"
								onCancel={() => setClosing(false)}
								onConfirm={() => {
									setClosing(false);
									discardEdits(session);
									for (const draft of lostDrafts) dropCellDraft(session.holder, draft);
									onClose();
								}}
							>
								<UnsavedEdits session={session} drafts={lostDrafts.length} /> stored neither on the server nor on this device.
							</ConfirmDialog>
						)}
						{notice && !presenting && (
							<div
								role={notice.tone === "error" ? "alert" : "status"}
								className={cn(
									"absolute left-1/2 z-30 flex max-w-[min(480px,calc(100%-32px))] -translate-x-1/2 items-center gap-2 rounded-sm border border-menu-line bg-float py-1.5 pr-1.5 pl-3 text-ui text-ink shadow-float group-has-[[data-problems],[data-problem-failure]]/canvas:top-4 group-has-[[data-problems],[data-problem-failure]]/canvas:bottom-auto",
									notice.noAgent && selection?.ownActions ? "bottom-10" : statusLine ? "bottom-10" : "bottom-4",
								)}
								data-document-notice={notice.tone}
							>
								<span className={cn("min-w-0 break-words", notice.tone === "error" && "text-red")}>{sanitize(notice.message)}</span>
								{notice.noAgent && agents.openAgents && (
									<Button type="button" size="sm" variant="ghost" data-open-agents="" onClick={agents.openAgents}>
										Open Agents
									</Button>
								)}
								<NoticeButtons
									key={notice.undo ? "decision" : "message"}
									notice={notice}
									last={!proposals.count}
									dismiss={() => setNotice(null)}
									onLost={() => liveHandle()?.focus()}
								/>
							</div>
						)}
						{!presenting && statusLine}
					</div>
				</div>
			</>
		),
	});
	return (
		<AuthorNamesContext.Provider value={agents.targets}>
			<DocumentLinksContext.Provider value={links}>
				<UnpostedContext.Provider value={drafts}>
					<Popover open={historyOpen} onOpenChange={onHistoryOpenChange} modal={false}>
						{regions}
					</Popover>
				</UnpostedContext.Provider>
			</DocumentLinksContext.Provider>
		</AuthorNamesContext.Provider>
	);
}

/** Left out where the server has no folders. */
function MoveItem({ client, onMove }: { client: DocumentsClient; onMove: () => void }) {
	if (!useFolders(client)) return null;
	return (
		<DropdownMenuItem onClick={onMove} data-move-document="">
			<DropdownMenuIcon>
				<FolderInput {...uiIcon()} />
			</DropdownMenuIcon>
			Move to folder…
		</DropdownMenuItem>
	);
}

/** Asks first where the document is: its own summary does not say. */
function MoveThisDocument({ client, id, title, onClose }: { client: DocumentsClient; id: string; title: string; onClose: () => void }) {
	const links = useLinksOf(client, id, 1);
	if (links.isPending) return null;
	const folder = links.data?.neighbors?.nodes.find((node) => node.id === id)?.folder;
	return <MoveToFolderDialog client={client} document={{ id, title, folder }} onClose={onClose} />;
}

function UnsavedEdits({ session, drafts }: { session: DocumentSession; drafts: number }) {
	const count = useStorePart(session.connection, (now) => (losesEdits(now) ? now.unsavedUpdates : 0)) + drafts;
	return count > 0 ? `${edits(count)} ${count === 1 ? "is" : "are"}` : "Your edits are";
}

function KeptEdits({ session }: { session: DocumentSession }) {
	const { waiting } = useOnlyHere(session);
	const isTyped = useStorePart(session.connection, (now) => now.unsavedUpdates > 0 && now.persistedLocally) && waiting === undefined;
	const left = useLeft(session);
	return (
		<>
			{isTyped && " Edits that were not sent stay here until you discard them in the list of documents."} <LeftCount left={left} />
		</>
	);
}

function PartFailed({ label, error, reset }: { label: string; error: unknown; reset: () => void }) {
	return (
		<div role="alert" className="p-3">
			<Callout tone="red" title={`Something went wrong in ${label}`}>
				{errorText(error)}
				<Button type="button" size="sm" variant="outline" className="ml-2" onClick={reset}>
					Try again
				</Button>
			</Callout>
		</div>
	);
}
