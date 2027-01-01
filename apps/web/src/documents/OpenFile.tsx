/**
 * A file or document folder of a worktree in the document editor: the canvas and controls of a cloud document, on the
 * buffer that the code view shows too. Review uses this buffer for Markdown. Decisions are local to the device. Git
 * owns version history.
 */
import {
	elementAnchor,
	fileAnchor,
	parsePage,
	resolveFileAnchor,
	resolveWebAnchor,
	sourceAnchor,
	sourceFiles,
	webSource,
} from "@pika/docs-source";
import { resolveAnchorRange, sourceOf } from "@pika/docs-text";
import type { AgentChange, DocAnchor, DocumentSession } from "@pika/documents";
import {
	Check,
	ChevronDown,
	Clock,
	Code,
	Copy,
	GitCompare,
	ListChecks,
	MessageSquareMore,
	Monitor,
	MoreHorizontal,
	PanelLeft,
	PenLine,
	X,
} from "lucide-react";
import {
	type KeyboardEvent,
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
import { flushSync } from "react-dom";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { uiIcon } from "../components/icons";
import { LateFailure } from "../components/LateFailure";
import { Callout, cn, IconButton, Popover, PopoverContent, PopoverTrigger } from "../components/ui";
import { Button } from "../components/ui/button";
import { SegmentedControl, SegmentedControlItem } from "../components/ui/segmented-control";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { copyText } from "../lib/clipboard";
import { readLocal, writeLocal } from "../lib/storage";
import { tip } from "../nodes/chrome/Tooltips";
import { NodeRequestError } from "../nodes/channel";
import { sanitize } from "../nodes/contract";
import { DocumentDiskBar } from "../nodes/DocumentDiskBar";
import { documentModeOf, type LocalDocumentMode } from "../nodes/document-text";
import { type EditorStore, type FileTab, isDirty, splitLeadingBom } from "../nodes/editor";
import { claimCodeDocument, getCodeDocumentSlots, releaseCodeDocument, subscribeCodeDocumentSlots } from "../nodes/editor-status";
import { baseName, dirName, joinPath } from "../nodes/files";
import type { FileAgents } from "../nodes/workspace/fileAgents";
import { StatusGlyph } from "../nodes/workspace/status";
import type { CodeContextSelection } from "../nodes/workspace/surfaceContext";
import type { Draft, DraftBook } from "./drafts";
import { FileChangesList } from "./FileChanges";
import { FileRemark } from "./FileRemark";
import { fileHolderOf, followPlaces, remarksOn } from "./fileRemarks";
import { createFolderSession, type FolderSession, isFolderSession, resolveFolderRoot } from "./files/folder";
import { BINARY_VERSION_NOTE, LocalHistoryDiff, LocalHistoryPanel } from "./files/LocalHistoryPanel";
import { draftSnapshotManager, LocalHistoryController } from "./files/localHistory";
import { createFileSession, type FileSession } from "./files/session";
import { UndoKeys } from "./files/UndoKeys";
import { useFileReview } from "./files/useFileReview";
import { useFolderReview } from "./files/useFolderReview";
import {
	filterLocalEntries,
	formatHistoryTime,
	type LocalHistoryEntry,
	localEntriesOf,
	shortCommit,
} from "./historyModel";
import { errorText, useMode, useStore } from "./hooks";
import type { DocumentMachines } from "./host";
import type { DocumentMode, ModeHandle, ModeSelection, ModeShell } from "./mode";
import { openSourceFile } from "./modes/source/controller";
import { bindLocalImages, createFileImageResolver, localImagesOf, repoConfineRoot } from "./modes/text/localImages";
import { useView } from "./modes/text/state";
import { openWebFile, webMainPath } from "./modes/web/controller";
import { OnlyHere } from "./OnlyHere";
import { SidePanel } from "./parts";
import { MODE_LOADERS, typeInfo } from "./registry";
import { VersionStepper } from "./ReviewControls";
import { SelectionActions } from "./SelectionActions";
import { bindSessionHolder } from "./sessionHolder";

export interface OpenFileProps {
	store: EditorStore;
	tab: FileTab;
	nodeName: string;
	/** Whether the node is connected now. */
	connected: boolean;
	/** The worktree the file is in, and its branch. */
	root?: string;
	branch?: string;
	agents?: FileAgents;
	/** Connected machines, scoped to this file's node, for compiling local LaTeX folders. */
	machines?: DocumentMachines;
	/** Whether the app's own Explorer sidebar is open beside this pane. */
	appSidebarVisible?: boolean;
	/** Opened inside Code mode, where `CodeStatusBar` already owns the bottom status line. */
	codeShell?: boolean;
	/** The focused split pane owns the shared Code status bar and diagnostics; unfocused panes stay read-only. */
	activePane?: boolean;
	/** Monaco with the file on the left and the buffer on the right, for the comparison. */
	comparison: ReactNode;
	/** Renders the comparison view for a specific file tab (e.g. a conflicting sibling in a local folder). */
	renderComparison?: (target: FileTab) => ReactNode;
	/** What happened after `onOpenCode`, above the text. */
	codeNotice?: ReactNode;
	/** The document is on the screen. What it returns runs when the document goes. */
	onShown?: () => (() => void) | undefined;
	onOpenCode: () => void;
	onShowDiff?: () => void;
	/** The buffer was edited: a preview tab is kept. */
	onEdit?: () => void;
}

export default function OpenFile(props: OpenFileProps) {
	const { store, tab, root, connected, nodeName } = props;
	const { key, tabIncarnation } = tab;
	const modeType: LocalDocumentMode = documentModeOf(tab.path) ?? "text";
	const [open, setOpen] = useState<{ incarnation: number; session: FileSession; offline?: boolean; mainPath?: string }>();
	const [folderError, setFolderError] = useState<string>();
	const [retry, setRetry] = useState(0);
	const mode = useMode(MODE_LOADERS, modeType);
	const openMeta = useRef({ root, nodeName, path: tab.path });
	openMeta.current = { root, nodeName, path: tab.path };
	const activeFolderRef = useRef<FolderSession | undefined>(undefined);

	useEffect(() => {
		if (modeType !== "text" && folderError && connected && store.files) setRetry((n) => n + 1);
	}, [modeType, folderError, connected, store]);

	// Re-resolve local Markdown image confinement if the repository root arrives after the tab opens.
	useEffect(() => {
		if (modeType === "text" && open && !isFolderSession(open.session) && root !== undefined) {
			localImagesOf(open.session)?.refresh?.();
		}
	}, [modeType, open, root]);

	// If a Typst file opened offline, re-resolve its project root once the node reconnects.
	useEffect(() => {
		if (modeType !== "typst" || !open?.offline || !connected || !store.files || !isFolderSession(open.session)) return;
		const prevSession = open.session;
		const prevMainPath = open.mainPath;
		let cancelled = false;
		void resolveFolderRoot(store.files, openMeta.current.path, openMeta.current.root, store, modeType).then(
			(resolved) => {
				if (cancelled || activeFolderRef.current !== prevSession) return;
				if (resolved.root === prevSession.root && resolved.mainPath === prevMainPath) {
					void prevSession.refresh();
					setOpen((cur) => (cur?.session === prevSession ? { ...cur, offline: false } : cur));
					return;
				}
				const now = store.tab(key);
				if (now?.kind !== "file" || now.tabIncarnation !== tabIncarnation) return;
				const next = createFolderSession(store, now, {
					modeType,
					root: resolved.root,
					...(resolved.listed.realRoot ? { realRoot: resolved.listed.realRoot } : {}),
					mainPath: resolved.mainPath,
					openedRelPath: resolved.openedRelPath,
					initialPaths: resolved.listed.paths,
					truncated: resolved.listed.truncated,
					nodeName: openMeta.current.nodeName,
				});
				bindSessionHolder(next, fileHolderOf(store, now.path));
				activeFolderRef.current = next;
				// Close after `next` registers its ref-counted holds so the open tab never drops to zero holds.
				prevSession.close();
				setOpen({ incarnation: tabIncarnation, session: next, offline: false, mainPath: resolved.mainPath });
			},
			() => {},
		);
		return () => {
			cancelled = true;
		};
	}, [modeType, open, connected, store, key, tabIncarnation]);

	useEffect(() => {
		if (modeType === "text") {
			activeFolderRef.current = undefined;
			setFolderError(undefined);
			store.openDocument(key);
			const now = store.tab(key);
			if (now?.kind !== "file" || now.tabIncarnation !== tabIncarnation) return;
			const session = createFileSession(store, now);
			bindSessionHolder(session, fileHolderOf(store, now.path));
			bindLocalImages(
				session,
				createFileImageResolver({
					getFiles: () => store.files,
					subscribe: store.subscribe,
					locations: () => [{ dir: dirName(now.path), root: repoConfineRoot(now.path, openMeta.current.root) }],
				}),
			);
			setOpen({ incarnation: tabIncarnation, session });
			return () => {
				// The views have written a composition that had not ended when they went, which is before this.
				session.close();
				store.holdDocument(key, false);
				void store.save(key);
			};
		}
		let cancelled = false;
		activeFolderRef.current = undefined;
		setFolderError(undefined);
		const cleanup = () => {
			cancelled = true;
			const current = activeFolderRef.current;
			activeFolderRef.current = undefined;
			const flushKeys = new Set<string>([key]);
			if (current) {
				const mainEntry = current.entryById("main");
				if (mainEntry) flushKeys.add(mainEntry.key);
				for (const file of sourceFiles(current.doc)) {
					const entry = current.entryById(file.id);
					if (entry) flushKeys.add(entry.key);
				}
				current.close();
			}
			store.holdDocument(key, false);
			// Non-workspace siblings were flushed on close via releaseHolds; flush surviving workspace tabs now.
			for (const flushKey of flushKeys) {
				if (store.tab(flushKey)) void store.save(flushKey);
			}
		};
		const files = store.files;
		if (!files) {
			if (modeType === "typst") {
				const now = store.tab(key);
				if (now?.kind === "file" && now.tabIncarnation === tabIncarnation && now.body.kind === "text") {
					const name = baseName(openMeta.current.path);
					const created = createFolderSession(store, now, {
						modeType,
						root: dirName(openMeta.current.path),
						mainPath: name,
						openedRelPath: name,
						initialPaths: [name],
						nodeName: openMeta.current.nodeName,
					});
					bindSessionHolder(created, fileHolderOf(store, now.path));
					activeFolderRef.current = created;
					setOpen({ incarnation: tabIncarnation, session: created, offline: true, mainPath: name });
					return cleanup;
				}
			}
			setFolderError(`Reconnect to ${sanitize(openMeta.current.nodeName)} to open this folder.`);
			return;
		}
		if (modeType === "web" && !files.canReadWebPage) {
			setFolderError(`Update Pika on ${sanitize(openMeta.current.nodeName)} to preview web pages.`);
			return;
		}
		void resolveFolderRoot(files, openMeta.current.path, openMeta.current.root, store, modeType).then(
			(resolved) => {
				if (cancelled) return;
				const now = store.tab(key);
				if (now?.kind !== "file" || now.tabIncarnation !== tabIncarnation) return;
				const created = createFolderSession(store, now, {
					modeType,
					root: resolved.root,
					...(resolved.listed.realRoot ? { realRoot: resolved.listed.realRoot } : {}),
					mainPath: resolved.mainPath,
					openedRelPath: resolved.openedRelPath,
					initialPaths: resolved.listed.paths,
					truncated: resolved.listed.truncated,
					nodeName: openMeta.current.nodeName,
				});
				bindSessionHolder(created, fileHolderOf(store, now.path));
				activeFolderRef.current = created;
				setOpen({ incarnation: tabIncarnation, session: created, offline: false, mainPath: resolved.mainPath });
			},
			(error: unknown) => {
				if (!cancelled) setFolderError(errorText(error));
			},
		);
		return cleanup;
	}, [store, key, tabIncarnation, modeType, retry]);

	if (mode.state === "failed") {
		const openCode = (
			<Button type="button" size="sm" variant="outline" onClick={props.onOpenCode}>
				Open as code
			</Button>
		);
		if (mode.reason) {
			return (
				<div className="flex min-h-0 flex-1 flex-col">
					{props.codeNotice}
					<LateFailure name="The document editor" reason={mode.reason} onRetry={mode.retry}>
						{openCode}
					</LateFailure>
				</div>
			);
		}
		return (
			<div className="p-3" role="alert">
				<Callout tone="red" title="The document editor could not be loaded">
					{mode.error}
					<Button type="button" size="sm" variant="outline" className="ml-2" onClick={mode.retry}>
						Try again
					</Button>
					<span className="ml-2">{openCode}</span>
				</Callout>
			</div>
		);
	}
	if (folderError !== undefined) {
		return (
			<div className="flex min-h-0 flex-1 flex-col">
				{props.codeNotice}
				<div className="p-3" role="alert">
					<Callout tone="red" title={`Could not open this ${modeType === "typst" ? "Typst" : modeType === "web" ? "web" : "LaTeX"} folder`}>
						{sanitize(folderError)}
						<Button type="button" size="sm" variant="outline" className="ml-2" onClick={() => setRetry((n) => n + 1)}>
							Try again
						</Button>
						<Button type="button" size="sm" variant="outline" className="ml-2" onClick={props.onOpenCode}>
							Open as code
						</Button>
					</Callout>
				</div>
			</div>
		);
	}
	if (mode.state !== "ready" || open?.incarnation !== tabIncarnation) {
		return (
			<p role="status" className="p-8 text-ui text-muted">
				Opening…
			</p>
		);
	}
	if (isFolderSession(open.session)) {
		return (
			<FolderFileView
				key={`${tabIncarnation}:${open.session.root}`}
				{...props}
				modeType={modeType}
				session={open.session}
				startedOffline={open.offline === true}
				mode={mode.value}
			/>
		);
	}
	return <TextFileView key={tabIncarnation} {...props} modeType={modeType} session={open.session} mode={mode.value} />;
}

interface Notice {
	message: string;
	tone: "info" | "error";
	undo?: (() => void) | undefined;
	keyboard?: boolean | undefined;
}

interface LocalPreview {
	entry: LocalHistoryEntry;
	content: string;
	title: string;
	timestamp: number;
	binary: boolean;
	/** Explicit only for Git commit blobs; drafts preserve the file's current BOM. */
	bom?: boolean;
}
const NOTICE_MS = 6_000;
const NO_AGENT = "No agent can take this now. The remark stays here.";
/** ProseMirror and the binding settle within 60 ms after the end of a composition. */
const COMPOSED_MS = 100;
/** Below this width, Review folds Current | Proposed into the mode menu and shortens the proposal count. */
const COMPACT_BAR_PX = 820;
/** Minimum visible room for the file name before the document view controls drop to a second row. */
const MIN_PATH_PX = 96;
/** The button of the files sidebar, with the gap behind it. */
const SIDEBAR_BUTTON_PX = 36;
/** Width of the OpenFile pane at or above which the foldable files & outline sidebar opens by default. */
const SIDEBAR_OPEN_MIN_PX = 1_180;
const FOLDER_SIDEBAR_KEY = "pika:folder-sidebar";
const QUOTE_CHARS = 2_000;

interface LocalReview {
	bar: ReactNode;
	cards: ReactNode;
	preview: FileSession | undefined;
	shellReview: ModeShell["review"];
	authorAt: (anchor?: DocAnchor) => string | undefined;
	showHistory: () => void;
	onKeyDownCapture: (event: KeyboardEvent) => void;
	has: (id: string) => boolean;
	remarkPath?: (relPath: string) => string | undefined;
	historyOpen: boolean;
	setHistoryOpen: (open: boolean) => void;
	recentDecisions: ReactNode;
}

function isFileAnchor(anchor: DocAnchor): boolean {
	return anchor.kind === "range" && typeof (anchor.data as { file?: unknown } | undefined)?.file === "string";
}

function anchorIdentity(session: FileSession, anchor: DocAnchor | undefined): string | undefined {
	if (!anchor) return undefined;
	if (isFolderSession(session)) {
		if (session.modeType === "web" && !isFileAnchor(anchor)) {
			const found = resolveWebAnchor(session.doc, anchor);
			return found ? `main:${found.from}:${found.to}` : undefined;
		}
		const found = resolveFileAnchor(session.doc, anchor);
		return found ? `${found.file.id}:${found.from}:${found.to}` : undefined;
	}
	const found = resolveAnchorRange(session.doc, anchor);
	return found ? `${found.from}:${found.to}` : undefined;
}

function selectionForAnchor(
	session: FileSession,
	fallbackPath: string,
	anchor: DocAnchor | undefined,
	remarkPath?: (relPath: string) => string | undefined,
): CodeContextSelection | undefined {
	if (!anchor) return undefined;
	const lineAt = (source: string, offset: number) => source.slice(0, offset).split("\n").length;
	if (isFolderSession(session)) {
		if (session.modeType === "web" && !isFileAnchor(anchor)) {
			const place = resolveWebAnchor(session.doc, anchor);
			if (!place) return undefined;
			const source = webSource(session.doc).toString();
			const mainRel = webMainPath(session);
			const fullPath = remarkPath?.(mainRel) ?? session.entryById("main")?.fullPath ?? joinPath(session.root, mainRel);
			return {
				path: fullPath,
				startLine: lineAt(source, place.from),
				endLine: lineAt(source, Math.max(place.from, place.to - 1)),
				snippet: source.slice(place.from, place.to),
			};
		}
		const place = resolveFileAnchor(session.doc, anchor);
		if (!place?.file.text) return undefined;
		const source = place.file.text.toString();
		const fullPath = remarkPath?.(place.file.path) ?? session.entryById(place.file.id)?.fullPath ?? joinPath(session.root, place.file.path);
		return {
			path: fullPath,
			startLine: lineAt(source, place.from),
			endLine: lineAt(source, Math.max(place.from, place.to - 1)),
			snippet: source.slice(place.from, place.to),
		};
	}
	const source = sourceOf(session.doc).toString();
	const range = resolveAnchorRange(session.doc, anchor);
	if (!range) return undefined;
	return {
		path: fallbackPath,
		startLine: lineAt(source, range.from),
		endLine: lineAt(source, Math.max(range.from, range.to - 1)),
		snippet: source.slice(range.from, range.to),
	};
}

function followFolderPlaces(remarks: DraftBook, session: FolderSession): () => void {
	const filesMap = session.doc.getMap("files");
	const isWeb = session.modeType === "web";
	const mainText = isWeb ? webSource(session.doc) : undefined;
	const follow = () => {
		const tree = isWeb ? parsePage(mainText!.toString()) : undefined;
		for (const { id, anchor } of remarks.all.get()) {
			if (isWeb && !isFileAnchor(anchor)) {
				const place = resolveWebAnchor(session.doc, anchor, tree);
				if (!place) continue;
				const next = place.element
					? elementAnchor(session.doc, tree!, place.element)
					: sourceAnchor(session.doc, place.from, Math.min(place.to, place.from + QUOTE_CHARS));
				remarks.move(id, { ...anchor, quote: next.quote, label: next.label, data: next.data });
				continue;
			}
			const place = resolveFileAnchor(session.doc, anchor);
			if (!place?.file.text) continue;
			const next = fileAnchor(place.file, place.from, Math.min(place.to, place.from + QUOTE_CHARS));
			remarks.move(id, { ...anchor, quote: next.quote, label: next.label, data: next.data });
		}
	};
	follow();
	filesMap.observeDeep(follow);
	mainText?.observe(follow);
	return () => {
		filesMap.unobserveDeep(follow);
		mainText?.unobserve(follow);
	};
}

/** Markdown file view: mounts `useFileReview` and Markdown's `useView`. */
function TextFileView(props: OpenFileProps & { modeType: LocalDocumentMode; session: FileSession; mode: DocumentMode }) {
	const { store, tab, agents, connected, session, mode } = props;
	const [activeChange, setActiveChange] = useState<string | null>(null);
	const [layoutRevision, setLayoutRevision] = useState(0);
	const [notice, setNotice] = useState<Notice | null>(null);
	const [compact, setCompact] = useState(false);
	const [view, setView] = useState<ModeHandle>();
	const notify = useCallback(
		(message: string, tone: Notice["tone"], undo?: () => void, keyboard?: boolean) => setNotice({ message, tone, undo, keyboard }),
		[],
	);
	const local = useFileReview({
		store,
		tab,
		root: props.root,
		branch: props.branch,
		agents,
		session,
		mode,
		view,
		connected,
		compact,
		activeChange,
		setActiveChange,
		revision: layoutRevision,
		notify,
	});

	// A search result, a link, or a chip that names a line.
	const goTo = useView(session, (state) => state.goTo);
	const { reveal: asked } = tab;
	useEffect(() => {
		if (!asked || !goTo) return;
		const lines = sourceOf(session.doc)
			.toString()
			.split("\n")
			.slice(0, asked.line - 1);
		goTo(lines.reduce((sum, line) => sum + line.length + 1, 0));
		store.clearReveal(tab.key);
	}, [asked, goTo, session, store, tab.key]);

	return (
		<FileViewBody
			{...props}
			activeFileTab={tab}
			attentionTabs={EMPTY_ATTENTION}
			hasHistory
			compact={compact}
			setCompact={setCompact}
			local={local as LocalReview}
			activeChange={activeChange}
			setActiveChange={setActiveChange}
			layoutRevision={layoutRevision}
			setLayoutRevision={setLayoutRevision}
			notice={notice}
			setNotice={setNotice}
			notify={notify}
			onView={setView}
		/>
	);
}

const EMPTY_ATTENTION: readonly { path: string; tab: FileTab }[] = [];

/** Local folder view (LaTeX / Typst / web): Direct and Review modes, foldable files & outline sidebar, and folder-wide disk attention. */
function FolderFileView(
	props: OpenFileProps & { modeType: LocalDocumentMode; session: FolderSession; startedOffline?: boolean; mode: DocumentMode },
) {
	const { store, tab, agents, session, mode, connected, startedOffline } = props;
	const [activeChange, setActiveChange] = useState<string | null>(null);
	const [layoutRevision, setLayoutRevision] = useState(0);
	const [notice, setNotice] = useState<Notice | null>(null);
	const [compact, setCompact] = useState(false);
	const [view, setView] = useState<ModeHandle>();
	const wasConnected = useRef(connected);
	useEffect(() => {
		if (!wasConnected.current && connected && !startedOffline) void session.refresh();
		wasConnected.current = connected;
	}, [connected, session, startedOffline]);
	const notify = useCallback(
		(message: string, tone: Notice["tone"], undo?: () => void, keyboard?: boolean) => setNotice({ message, tone, undo, keyboard }),
		[],
	);
	const local = useFolderReview({
		store,
		tab,
		branch: props.branch,
		compact,
		agents,
		session,
		mode,
		view,
		connected,
		activeChange,
		setActiveChange,
		revision: layoutRevision,
		notify,
		nodeName: props.nodeName,
	});
	const activeFolderTab = useStore(session.activeTab);
	const activeFolderPath = useStore(session.activePath);
	const folderBranch = useStore(session.branch);
	const attentionTabs = useStore(session.attentionTabs);
	const folderNotice = useStore(session.folderNotice);
	const folderDirty = useStore(session.dirty);
	const folderSaving = useStore(session.saving);
	const activeFilePath = activeFolderPath ? joinPath(session.root, activeFolderPath) : undefined;
	const activeAbsent = activeFolderTab === undefined && activeFolderPath !== undefined;
	const liveBranch = folderBranch === undefined ? undefined : (folderBranch ?? null);
	const containerRef = useRef<HTMLDivElement>(null);
	const [sidebarChoice, setSidebarChoice] = useState<boolean | undefined>(() => {
		const stored = readLocal(FOLDER_SIDEBAR_KEY);
		return stored === "open" ? true : stored === "closed" ? false : undefined;
	});
	const [wideEnough, setWideEnough] = useState(false);

	useEffect(() => {
		const el = containerRef.current;
		if (!el) return;
		const measure = () => setWideEnough(el.getBoundingClientRect().width >= SIDEBAR_OPEN_MIN_PX);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	const sidebarOpen = sidebarChoice ?? (!props.appSidebarVisible && wideEnough);
	const toggleSidebar = () => {
		const next = !sidebarOpen;
		setSidebarChoice(next);
		writeLocal(FOLDER_SIDEBAR_KEY, next ? "open" : "closed");
	};

	const { reveal: asked } = tab;
	useEffect(() => {
		if (!asked || !view) return;
		const relPath = tab.path.startsWith(`${session.root}/`) ? tab.path.slice(session.root.length + 1) : tab.path;
		if (session.modeType === "web" && relPath === webMainPath(session)) {
			const content = webSource(session.doc).toString();
			const lines = content.split("\n").slice(0, asked.line - 1);
			const offset = Math.min(
				content.length,
				lines.reduce((sum, line) => sum + line.length + 1, 0),
			);
			if (content.length > 0) {
				const start = offset < content.length ? offset : content.length - 1;
				const end = Math.min(content.length, start + 1);
				void view.reveal(sourceAnchor(session.doc, start, end), true);
			} else {
				openWebFile(session, "main");
			}
			store.clearReveal(tab.key);
			return;
		}
		const entry = session.entryByPath(relPath);
		const file = sourceFiles(session.doc).find((item) => (entry ? item.id === entry.id : item.path === tab.name));
		if (file?.text) {
			const content = file.text.toString();
			const lines = content.split("\n").slice(0, asked.line - 1);
			const offset = Math.min(
				content.length,
				lines.reduce((sum, line) => sum + line.length + 1, 0),
			);
			if (content.length > 0) {
				const start = offset < content.length ? offset : content.length - 1;
				const end = Math.min(content.length, start + 1);
				void view.reveal(fileAnchor(file, start, end), true);
			} else if (session.modeType === "web") {
				openWebFile(session, file.id);
			} else {
				openSourceFile(session, file.id);
			}
		}
		store.clearReveal(tab.key);
	}, [asked, session, store, tab.key, tab.name, tab.path, view]);

	return (
		<FileViewBody
			{...props}
			containerRef={containerRef}
			activeFileTab={activeFolderTab ?? tab}
			{...(activeFilePath !== undefined ? { activeFilePath } : {})}
			activeAbsent={activeAbsent}
			{...(liveBranch !== undefined ? { liveBranch } : {})}
			attentionTabs={attentionTabs}
			folderDirty={folderDirty}
			folderSaving={folderSaving}
			{...(folderNotice !== undefined ? { folderNotice } : {})}
			hasHistory
			compact={compact}
			setCompact={setCompact}
			local={local as LocalReview}
			activeChange={activeChange}
			setActiveChange={setActiveChange}
			layoutRevision={layoutRevision}
			setLayoutRevision={setLayoutRevision}
			notice={notice}
			setNotice={setNotice}
			notify={notify}
			onView={setView}
			{...(mode.Sidebar ? { sidebar: { open: sidebarOpen, toggle: toggleSidebar } } : {})}
		/>
	);
}

interface FileViewBodyProps extends OpenFileProps {
	modeType: LocalDocumentMode;
	session: FileSession;
	mode: DocumentMode;
	containerRef?: RefObject<HTMLDivElement | null>;
	activeFileTab: FileTab;
	activeFilePath?: string;
	activeAbsent?: boolean;
	liveBranch?: string | null;
	attentionTabs: readonly { path: string; tab: FileTab }[];
	folderDirty?: boolean;
	folderSaving?: boolean;
	folderNotice?: string;
	hasHistory: boolean;
	/** The bar is below `COMPACT_BAR_PX`. Kept above, since the controls of Review fold with it. */
	compact: boolean;
	setCompact: (compact: boolean) => void;
	local: LocalReview;
	activeChange: string | null;
	setActiveChange: (id: string | null) => void;
	layoutRevision: number;
	setLayoutRevision: (update: (n: number) => number) => void;
	notice: Notice | null;
	setNotice: (notice: Notice | null) => void;
	notify: (message: string, tone: Notice["tone"], undo?: () => void, keyboard?: boolean) => void;
	onView: (handle: ModeHandle | undefined) => void;
	sidebar?: { open: boolean; toggle: () => void };
}

function FileViewBody({
	store,
	tab,
	nodeName,
	connected,
	root,
	branch,
	agents,
	machines,
	comparison,
	renderComparison,
	codeNotice,
	codeShell = false,
	activePane = true,
	onOpenCode,
	onShown,
	onShowDiff,
	onEdit,
	modeType,
	session,
	mode,
	containerRef,
	activeFileTab,
	activeFilePath,
	activeAbsent = false,
	liveBranch,
	attentionTabs,
	folderDirty = false,
	folderSaving = false,
	folderNotice,
	hasHistory,
	compact,
	setCompact,
	local,
	activeChange,
	setActiveChange,
	layoutRevision,
	setLayoutRevision,
	notice,
	setNotice,
	notify,
	onView,
	sidebar,
}: FileViewBodyProps) {
	const changes = useStore(session.changes);
	const [listOpen, setListOpen] = useState(false);
	const [selection, setSelection] = useState<ModeSelection | null>(null);
	/** The field for a remark, while it is open. `id`: of the remark, once anything is written. */
	const [writing, setWriting] = useState<{ key: string; anchor: DocAnchor; id: string | undefined } | null>(null);
	const handles = useRef<ModeHandle[]>([]);
	const menuToCanvas = useRef(false);
	const canvas = useRef<HTMLDivElement>(null);
	const barRef = useRef<HTMLDivElement>(null);
	const stateRef = useRef<HTMLSpanElement>(null);
	const actionsRef = useRef<HTMLSpanElement>(null);
	const toolbarWrapRef = useRef<HTMLSpanElement>(null);
	const toolbarPx = useRef(88);
	const [narrowBar, setNarrowBar] = useState(false);
	const isFolder = isFolderSession(session);
	const { key } = tab;
	const activeKey = activeFileTab.key;
	const readOnly =
		activeAbsent ||
		activeFileTab.document?.unreadable !== undefined ||
		activeFileTab.disk?.kind === "deleted" ||
		activeFileTab.body.kind === "missing";

	// --- Local file history ---------------------------------------------------------------------------------------

	const files = connected ? store.files : undefined;
	const historyPath = activeFileTab.path;
	const historyControllers = useRef(new Map<string, LocalHistoryController>());
	let historyController = historyControllers.current.get(historyPath);
	if (!historyController) {
		historyController = new LocalHistoryController(files, historyPath, session, store);
		historyControllers.current.set(historyPath, historyController);
	}
	const controller = historyController;
	const historyState = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
	const historyCapable = files?.fileHistory === true;
	const historyTriggerRef = useRef<HTMLButtonElement>(null);
	const [historyPreview, setHistoryPreview] = useState<LocalPreview | null>(null);
	const [historyPreviewWanted, setHistoryPreviewWanted] = useState<string | undefined>(undefined);
	const [historyView, setHistoryView] = useState<"diff" | "preview">("diff");
	const [historyRestoring, setHistoryRestoring] = useState(false);
	const historyRequest = useRef(0);
	const historyPathRef = useRef(historyPath);
	historyPathRef.current = historyPath;
	const historySessionRef = useRef(session);
	historySessionRef.current = session;
	const historyFilesRef = useRef(files);
	historyFilesRef.current = files;
	const shownEntryId = historyPreview?.entry.id ?? historyPreviewWanted;
	const shownEntryRef = useRef(shownEntryId);
	shownEntryRef.current = shownEntryId;

	useEffect(() => {
		controller.update(files, session, store);
	}, [controller, files, session, store]);
	useEffect(() => {
		if (!local.historyOpen) return;
		controller.activate(shownEntryRef.current);
		return () => controller.deactivate();
	}, [local.historyOpen, controller]);
	useEffect(() => {
		controller.setShownId(shownEntryId);
	}, [controller, shownEntryId]);
	useEffect(() => {
		historyRequest.current += 1;
		setHistoryPreview(null);
		setHistoryPreviewWanted(undefined);
	}, [historyPath, session]);
	useEffect(
		() => () => {
			historyRequest.current += 1;
		},
		[],
	);
	useEffect(() => {
		const manager = draftSnapshotManager(store);
		manager.setFiles(files);
		manager.setObserver((path) => {
			if (path === historyPathRef.current) void controller.refreshDrafts();
		});
		return () => {
			manager.setObserver(undefined);
			void manager.flush();
		};
	}, [store, files, controller]);

	const closeHistoryPreview = () => {
		historyRequest.current += 1;
		setHistoryPreview(null);
		setHistoryPreviewWanted(undefined);
	};
	const loadLocalEntry = async (
		entry: LocalHistoryEntry,
		mine: number,
		pathAtStart: string,
		sessionAtStart: DocumentSession,
		filesAtStart: typeof files,
	) => {
		if (!filesAtStart?.fileHistory) return;
		const stillCurrent = () =>
			mine === historyRequest.current &&
			pathAtStart === historyPathRef.current &&
			sessionAtStart === historySessionRef.current &&
			filesAtStart === historyFilesRef.current;
		setHistoryPreviewWanted(entry.id);
		try {
			let content = "";
			let title = "";
			let binary = false;
			let bom: boolean | undefined;
			if (entry.kind === "draft") {
				const result = await filesAtStart.draftRead(pathAtStart, entry.entry.id);
				if (!stillCurrent()) return;
				title = sanitize(entry.entry.summary ?? "") || `Draft · ${formatHistoryTime(entry.timestamp)}`;
				if (result.content.includes("\0")) binary = true;
				else content = splitLeadingBom(result.content).bodyText;
			} else {
				const result = await filesAtStart.gitShow({
					path: pathAtStart,
					commit: entry.entry.commit,
					pathAtCommit: entry.entry.path,
				});
				if (!stillCurrent()) return;
				title = sanitize(entry.entry.subject) || shortCommit(entry.entry.commit);
				if (result.encoding === "base64" || (result as { binary?: unknown }).binary === true) binary = true;
				else {
					const split = splitLeadingBom(result.data);
					if (split.bodyText.includes("\0")) binary = true;
					else {
						content = split.bodyText;
						bom = split.hasLeadingBom;
					}
				}
			}
			if (!stillCurrent()) return;
			setHistoryPreview({
				entry,
				content,
				title,
				timestamp: entry.timestamp,
				binary,
				...(bom === undefined ? {} : { bom }),
			});
			setHistoryView("diff");
			local.setHistoryOpen(false);
		} catch (error) {
			if (!stillCurrent()) return;
			setHistoryPreviewWanted(undefined);
			if (entry.kind === "draft" && error instanceof NodeRequestError && error.code === "not_found") {
				void controller.refresh();
				notify("That draft is gone. History was refreshed.", "info");
			} else {
				notify(`The version could not be opened: ${errorText(error)}`, "error");
			}
		}
	};
	const showLocalEntry = (entry: LocalHistoryEntry) => {
		if (!files?.fileHistory) return;
		const mine = ++historyRequest.current;
		return loadLocalEntry(entry, mine, historyPath, session, files);
	};
	const currentLocalText = isFolder
		? activeFileTab.body.kind === "text"
			? activeFileTab.body.text
			: ""
		: sourceOf(session.doc).toString();
	const folderRelPath = isFolder
		? activeFileTab.path.startsWith(`${session.root}/`)
			? activeFileTab.path.slice(session.root.length + 1)
			: activeFileTab.name
		: undefined;
	const restoreLocalPreview = async () => {
		const preview = historyPreview;
		if (!preview || preview.binary) return;
		const mine = historyRequest.current;
		const pathAtStart = historyPath;
		const sessionAtStart = session;
		setHistoryRestoring(true);
		try {
			const result = await sessionAtStart.restoreLocalText(preview.content, folderRelPath, preview.bom);
			if (mine !== historyRequest.current || pathAtStart !== historyPathRef.current || sessionAtStart !== historySessionRef.current) return;
			if (result === "failed" || result === "conflict") {
				const tabNow = store.tab(activeFileTab.key);
				const why =
					result === "conflict"
						? "The file changed on disk."
						: tabNow?.kind === "file" && tabNow.saveError
							? tabNow.saveError
							: "The file could not be saved.";
				notify(`The version was not restored: ${why}`, "error");
				return;
			}
			closeHistoryPreview();
			notify(`Restored ${preview.title}`, "info");
		} catch (error) {
			if (mine !== historyRequest.current || pathAtStart !== historyPathRef.current || sessionAtStart !== historySessionRef.current) return;
			notify(`The version was not restored: ${errorText(error)}`, "error");
		} finally {
			setHistoryRestoring(false);
		}
	};
	const localFiltered = filterLocalEntries(localEntriesOf(historyState), historyState.searchQuery);
	const previewEntryId = historyPreview?.entry.id;
	const localPreviewIndex = previewEntryId ? localFiltered.findIndex((entry) => entry.id === previewEntryId) : -1;
	const olderLocal = localPreviewIndex >= 0 ? localFiltered[localPreviewIndex + 1] : undefined;
	const newerLocal = localPreviewIndex >= 0 ? localFiltered[localPreviewIndex - 1] : undefined;
	const localOlderDisabled =
		!historyPreview || localPreviewIndex < 0 || (!olderLocal && (!historyState.nextCursor || historyState.loadingMore));
	const localNewerDisabled = !historyPreview || localPreviewIndex < 0 || !newerLocal;
	const stepLocalHistory = async (direction: 1 | -1) => {
		if (!historyPreview || !files?.fileHistory) return;
		const mine = ++historyRequest.current;
		const pathAtStart = historyPath;
		const sessionAtStart = session;
		const filesAtStart = files;
		const stillCurrent = () =>
			mine === historyRequest.current &&
			pathAtStart === historyPathRef.current &&
			sessionAtStart === historySessionRef.current &&
			filesAtStart === historyFilesRef.current;
		const listNow = () => {
			const now = controller.getSnapshot();
			return filterLocalEntries(localEntriesOf(now), now.searchQuery);
		};
		const list = listNow();
		const at = list.findIndex((entry) => entry.id === historyPreview.entry.id);
		if (at < 0) return;
		let target: LocalHistoryEntry | undefined = list[at + direction];
		if (!target && direction === 1) {
			const now = controller.getSnapshot();
			if (now.nextCursor && !now.loadingMore) {
				const loaded = await controller.loadMore();
				if (!stillCurrent()) return;
				if (loaded) {
					const after = listNow();
					const nextAt = after.findIndex((entry) => entry.id === historyPreview.entry.id);
					target = nextAt >= 0 ? after[nextAt + 1] : undefined;
				}
			}
		}
		if (!stillCurrent() || !target) return;
		await loadLocalEntry(target, mine, pathAtStart, sessionAtStart, filesAtStart);
	};
	const historyPreviewSession = useMemo(() => {
		if (!historyPreview || historyPreview.binary || historyView !== "preview" || isFolder) return undefined;
		const doc = new Y.Doc();
		sourceOf(doc).insert(0, historyPreview.content);
		const awareness = new Awareness(doc);
		const next: DocumentSession = {
			...session,
			doc,
			readOnly: true,
			awareness,
			close: () => {
				awareness.destroy();
				doc.destroy();
			},
		};
		return next;
	}, [session, historyPreview, historyView, isFolder]);
	useEffect(() => () => historyPreviewSession?.close(), [historyPreviewSession]);

	const reviewRef = useRef(local);
	reviewRef.current = local;
	const undoButton = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (notice?.keyboard) undoButton.current?.focus({ preventScroll: true });
	}, [notice]);
	useEffect(() => {
		if (notice?.tone !== "info") return;
		const timer = setTimeout(() => {
			if (undoButton.current === document.activeElement) handles.current.at(-1)?.focus();
			setNotice(null);
		}, NOTICE_MS);
		return () => clearTimeout(timer);
	}, [notice, setNotice]);
	const liveHandle = () => handles.current.at(-1);

	// Leaving the page is the last moment to save without a question.
	useEffect(() => {
		const onHidden = () => {
			if (document.visibilityState !== "hidden") return;
			if (isFolderSession(session)) void session.saveAll();
			else void store.save(key);
		};
		document.addEventListener("visibilitychange", onHidden);
		return () => document.removeEventListener("visibilitychange", onHidden);
	}, [store, key, session]);

	useEffect(() => onShown?.(), []);

	const [chosen, setChosen] = useState<string>();
	const recipient = chosen ?? local.authorAt(writing?.anchor ?? selection?.anchor) ?? agents?.activeId;
	const target = agents?.targets.find((each) => each.id === recipient && each.disabledReason === undefined);

	const latest = useRef({ onEdit, onShowDiff, agents, activeFileTab, targetId: target?.id });
	useEffect(() => {
		latest.current = { onEdit, onShowDiff, agents, activeFileTab, targetId: target?.id };
	});
	useEffect(() => {
		if (isFolderSession(session)) {
			const filesMap = session.doc.getMap("files");
			const onFiles = (_events: unknown, transaction: { origin: unknown }) => {
				if (transaction.origin === session.localOrigin) latest.current.onEdit?.();
				requestAnimationFrame(() => setLayoutRevision((n) => n + 1));
			};
			filesMap.observeDeep(onFiles);
			if (session.modeType === "web") {
				const html = webSource(session.doc);
				const onHtml = (event: { transaction: { origin: unknown } }) => {
					if (event.transaction.origin === session.localOrigin) latest.current.onEdit?.();
					requestAnimationFrame(() => setLayoutRevision((n) => n + 1));
				};
				html.observe(onHtml);
				return () => {
					filesMap.unobserveDeep(onFiles);
					html.unobserve(onHtml);
				};
			}
			return () => filesMap.unobserveDeep(onFiles);
		}
		const text = sourceOf(session.doc);
		const onText = (event: { transaction: { local: boolean; origin: unknown } }) => {
			if (event.transaction.origin === session.localOrigin) latest.current.onEdit?.();
			// Edits move the text without a scroll; what floats at a place has to follow.
			requestAnimationFrame(() => setLayoutRevision((n) => n + 1));
		};
		text.observe(onText);
		return () => text.unobserve(onText);
	}, [session, setLayoutRevision]);

	// --- Input methods -------------------------------------------------------------------------------------------

	const composed = useRef<ReturnType<typeof setTimeout>>(undefined);
	const onCompositionStart = () => {
		clearTimeout(composed.current);
		store.holdDocument(activeKey, true);
	};
	/** Also when the focus goes: the views then write what was composed. */
	const onCompositionEnd = () => {
		clearTimeout(composed.current);
		composed.current = setTimeout(() => store.holdDocument(activeKey, false), COMPOSED_MS);
	};
	useEffect(() => () => clearTimeout(composed.current), []);

	// --- The shell of the mode: the one place that implements it --------------------------------------------------

	const actions = useMemo(
		() => ({
			setSelection,
			activateThread: () => {},
			// Disk marks lead to the list. Proposals have their own cards.
			activateChange: (id: string | null) => {
				setActiveChange(id);
				if (id !== null && !reviewRef.current.has(id)) setListOpen(true);
			},
			showHistory: () => reviewRef.current.showHistory(),
			bind: (handle: ModeHandle) => {
				handles.current.push(handle);
				onView(handle);
				return () => {
					handles.current = handles.current.filter((item) => item !== handle);
					onView(handles.current.at(-1));
					// A view that goes in the middle of a composition gets no end of it.
					store.holdDocument(latest.current.activeFileTab.key, false);
				};
			},
			notify,
			askAgent: (request: { prompt: string; anchor?: DocAnchor; quote?: string }) => {
				if (!isFolderSession(session)) {
					notify("Select the text first, then choose Request change.", "info");
					return;
				}
				const currentAgents = latest.current.agents;
				if (!currentAgents) {
					notify(NO_AGENT, "error");
					return;
				}
				const active = latest.current.activeFileTab;
				const activeRel = active.path.startsWith(`${session.root}/`) ? active.path.slice(session.root.length + 1) : active.name;
				const selected = selectionForAnchor(session, active.path, request.anchor, reviewRef.current.remarkPath) ?? {
					path: reviewRef.current.remarkPath?.(activeRel) ?? active.path,
					startLine: 1,
					endLine: 1,
					snippet: request.quote ?? "",
				};
				void currentAgents.ask(latest.current.targetId, selected, request.prompt).then(
					(ok) => {
						if (!ok) notify("No agent composer could be opened.", "error");
					},
					(error: unknown) => notify(errorText(error), "error"),
				);
			},
			layoutChanged: () => setLayoutRevision((n) => n + 1),
			setPresenting: () => {},
		}),
		[notify, onView, session, setActiveChange, setLayoutRevision, store],
	);
	const shell = useMemo<ModeShell>(
		() => ({
			...actions,
			readOnly,
			...(machines && { machines }),
			...(local.shellReview && { review: local.shellReview, notesVisible: true }),
			threads: [],
			changes: changes.flatMap(({ id, author, anchors }) => anchors.map((anchor) => ({ id, anchor, author, active: id === activeChange }))),
			pending: changes,
			activeChange,
		}),
		[actions, activeChange, changes, readOnly, machines, local.shellReview],
	);

	const reveal = (change: AgentChange) => {
		setActiveChange(change.id);
		const handle = liveHandle();
		const [anchor] = change.anchors;
		if (!handle?.revealChange?.(change.id) && anchor) void handle?.reveal(anchor);
	};
	const review = () => {
		const next = changes[(changes.findIndex(({ id }) => id === activeChange) + 1) % changes.length];
		if (!next) return;
		setListOpen(true);
		reveal(next);
	};

	const jumpToFolderFile = (relPath: string) => {
		if (!isFolderSession(session)) return;
		if (session.modeType === "web" && relPath === webMainPath(session)) {
			const html = webSource(session.doc);
			if (html.length > 0) void liveHandle()?.reveal(sourceAnchor(session.doc, 0, 1), true);
			else openWebFile(session, "main");
			return;
		}
		const entry = session.entryByPath(relPath);
		const file = sourceFiles(session.doc).find((item) => (entry ? item.id === entry.id : item.path === relPath));
		if (!file) return;
		if (file.text && file.text.length > 0) void liveHandle()?.reveal(fileAnchor(file, 0, 1), true);
		else if (session.modeType === "web") openWebFile(session, file.id);
		else openSourceFile(session, file.id);
	};

	// --- A remark for an agent -----------------------------------------------------------------------------------

	const remarks = useMemo(() => remarksOn(store, tab.path), [store, tab.path]);
	useEffect(() => (isFolderSession(session) ? followFolderPlaces(remarks, session) : followPlaces(remarks, session)), [remarks, session]);
	const waiting = useStore(remarks.shape);
	/** The remark that is on its way to an agent. */
	const [handing, setHanding] = useState<string>();
	const left = waiting.filter(({ id }) => id !== handing);
	const remarkField = useRef<HTMLTextAreaElement>(null);
	const openRemark = ({ id, anchor }: Draft) => setWriting({ key: id, anchor, id });
	const startRemark = () => {
		if (!selection) return;
		const { anchor } = selection;
		const currentPlace = anchorIdentity(session, anchor);
		const same = currentPlace ? left.find(({ id }) => anchorIdentity(session, placeOf(id)) === currentPlace) : undefined;
		if (same) openRemark(same);
		else setWriting({ key: "new", anchor, id: undefined });
	};
	// Sent or discarded in another window.
	const isGone = writing?.id !== undefined && !waiting.some(({ id }) => id === writing.id);
	useEffect(() => {
		if (isGone) setWriting(null);
	}, [isGone]);
	const placeOf = (id: string) => remarks.all.get().find((remark) => remark.id === id)?.anchor;
	/** At its words, or at the top of the text when they are gone: what was written has to be reachable. */
	const rectOfRemark = (now: DocAnchor): DOMRect | null => {
		// Always of the view that is shown: the one in which the words were selected can be gone.
		const exists = isFolderSession(session)
			? session.modeType === "web" && !isFileAnchor(now)
				? resolveWebAnchor(session.doc, now) !== null
				: resolveFileAnchor(session.doc, now) !== null
			: resolveAnchorRange(session.doc, now) !== null;
		if (exists) return liveHandle()?.rectOf(now) ?? null;
		const area = canvas.current?.getBoundingClientRect();
		return area ? new DOMRect(area.left + area.width / 2, area.top, 0, 0) : null;
	};
	/** Opens the one after the open one, so that several can all be reached. */
	const showRemark = () => {
		const next = left[(left.findIndex(({ id }) => id === writing?.id) + 1) % left.length];
		if (!next) return;
		flushSync(() => openRemark(next));
		void liveHandle()?.reveal(placeOf(next.id) ?? next.anchor, false);
		const focus = () => remarkField.current?.focus({ preventScroll: true });
		focus();
		// It takes no focus while its place is out of view, and is placed again in the frame after the scroll.
		requestAnimationFrame(() => requestAnimationFrame(focus));
	};
	const handOver = async (remark: Draft, sent: Promise<boolean>) => {
		let problem: string | undefined;
		try {
			if (!(await sent)) problem = "No agent composer could be opened.";
		} catch (error) {
			problem = errorText(error);
		}
		if (problem !== undefined) {
			notify(`${problem} The remark is still here.`, "error");
			setWriting((now) => now ?? { key: remark.id, anchor: remark.anchor, id: remark.id });
		}
		// Written on meanwhile, as in another window, it is another remark.
		else if (
			remarks.all
				.get()
				.find(({ id }) => id === remark.id)
				?.text.trim() === remark.text
		)
			remarks.remove(remark.id);
		setHanding(undefined);
	};
	const sendRemark = (remark: Draft) => {
		if (!agents) throw new Error(NO_AGENT);
		const selected = selectionForAnchor(session, activeFileTab.path, placeOf(remark.id) ?? remark.anchor, reviewRef.current.remarkPath);
		if (!selected) throw new Error("Not sent: the words that this is about are no longer in the file.");
		setHanding(remark.id);
		setWriting(null);
		setSelection(null);
		void handOver(remark, agents.ask(target?.id, selected, remark.text));
	};

	const part = (label: string, node: ReactNode) => (
		<ErrorBoundary
			label={label}
			resetKey={session}
			fallback={({ error, reset }) => (
				<div role="alert" className="p-3">
					<Callout tone="red" title={`Something went wrong in ${label}`}>
						{errorText(error)}
						<Button type="button" size="sm" variant="outline" className="ml-2" onClick={reset}>
							Try again
						</Button>
					</Callout>
				</div>
			)}
		>
			{node}
		</ErrorBoundary>
	);
	const { Sidebar, Canvas, Toolbar, StatusLine, SelectionTools, MenuItems } = mode;
	const shown = local.preview
		? {
				session: local.preview,
				shell: {
					...actions,
					readOnly: true,
					...(machines && { machines }),
					threads: [],
					changes: [],
					pending: [],
					activeChange: null,
				},
				activePane,
			}
		: { session, shell, activePane };
	const historyPreviewShown = historyPreviewSession
		? {
				session: historyPreviewSession,
				shell: {
					...actions,
					readOnly: true,
					...(machines && { machines }),
					threads: [],
					changes: [],
					pending: [],
					activeChange: null,
				},
				activePane,
			}
		: undefined;
	const shownPath = activeFilePath ?? activeFileTab.path;
	const shownBranch = liveBranch !== undefined ? liveBranch : branch;
	const relative = root && shownPath.startsWith(`${root}/`) ? shownPath.slice(root.length + 1) : shownPath;
	const comparing =
		!activeAbsent &&
		activeFileTab.compare &&
		activeFileTab.disk !== undefined &&
		activeFileTab.disk.kind !== "deleted" &&
		activeFileTab.disk.text !== undefined;
	const otherAttention = activeAbsent ? attentionTabs : attentionTabs.filter((item) => item.tab.key !== activeFileTab.key);
	const hasSidebarButton = sidebar !== undefined;
	useLayoutEffect(() => {
		const bar = barRef.current;
		if (!bar) return;
		const measure = () => {
			const width = Math.round(bar.getBoundingClientRect().width || bar.clientWidth);
			if (width <= 0) {
				setCompact(false);
				setNarrowBar(false);
				return;
			}
			const nowCompact = width <= COMPACT_BAR_PX;
			setCompact(nowCompact);
			// Wait for the compact controls to render before deciding whether the view switch needs a second row.
			if (nowCompact !== compact) return;
			const tb = toolbarWrapRef.current;
			const tbWidth = tb ? tb.getBoundingClientRect().width : 0;
			if (tbWidth > 0) toolbarPx.current = tbWidth;
			const style = getComputedStyle(bar);
			const inner =
				width -
				(Number.parseFloat(style.paddingLeft) || 0) -
				(Number.parseFloat(style.paddingRight) || 0) -
				(hasSidebarButton ? SIDEBAR_BUTTON_PX : 0);
			const stateEl = stateRef.current;
			const stateWidth = stateEl ? stateEl.getBoundingClientRect().width : 0;
			const stateRoom = stateWidth > 2 ? stateWidth + 6 : 0;
			const actionsWidth = actionsRef.current?.getBoundingClientRect().width ?? 0;
			const otherActions = tbWidth > 0 ? Math.max(0, actionsWidth - tbWidth - 4) : actionsWidth;
			setNarrowBar(Boolean(Toolbar && !comparing && otherActions + toolbarPx.current + 4 + stateRoom + MIN_PATH_PX + 12 > inner));
		};
		measure();
		const observer = new ResizeObserver(measure);
		for (const el of [bar, actionsRef.current, stateRef.current]) if (el) observer.observe(el);
		return () => observer.disconnect();
	}, [
		compact,
		setCompact,
		hasSidebarButton,
		activeAbsent,
		Toolbar,
		comparing,
		local.preview,
		changes.length,
		left.length,
		connected,
		activeFileTab.saveError,
		activeFileTab.saving,
		activeFileTab.disk,
	]);
	const toolbar =
		Toolbar && !comparing && part("the document controls", <Toolbar key={local.preview ? "proposed" : "current"} {...shown} />);
	const codeSlots = useSyncExternalStore(subscribeCodeDocumentSlots, getCodeDocumentSlots);
	const codeOwner = useRef({}).current;
	const statusLineAvailable = Boolean(StatusLine) && !comparing && !activeAbsent;
	const inlineStatusLine = !codeShell && statusLineAvailable;
	const portedStatusLine = codeShell && activePane && statusLineAvailable && codeSlots.left !== null && codeSlots.right !== null;
	useEffect(() => {
		if (!portedStatusLine) return;
		claimCodeDocument(codeOwner);
		return () => releaseCodeDocument(codeOwner);
	}, [codeOwner, portedStatusLine]);
	const inlineStatus = StatusLine && inlineStatusLine ? <StatusLine key={local.preview ? "proposed" : "current"} {...shown} /> : null;
	const portedStatus =
		StatusLine && portedStatusLine && codeSlots.left && codeSlots.right ? (
			<StatusLine key={local.preview ? "proposed" : "current"} {...shown} statusSlots={{ left: codeSlots.left, right: codeSlots.right }} />
		) : null;
	return (
		<Popover open={local.historyOpen} onOpenChange={local.setHistoryOpen} modal={false}>
			<div ref={containerRef} className="flex min-h-0 min-w-0 flex-1 flex-col bg-page" data-open-file={tab.path}>
			<div
				ref={barRef}
				className="@container/file flex h-11 shrink-0 items-center gap-2 border-b border-line px-4 @max-[720px]/file:gap-1.5 @max-[720px]/file:px-3"
				data-file-bar=""
			>
				{sidebar && (
					<IconButton
						type="button"
						label="Files and outline"
						variant="ghost"
						aria-expanded={sidebar.open}
						onClick={sidebar.toggle}
						{...tip("Files and outline")}
						data-folder-sidebar-toggle=""
					>
						<PanelLeft {...uiIcon()} />
					</IconButton>
				)}
				<span className="flex min-w-0 items-center gap-1.5 overflow-hidden text-ui text-ink" {...tip(sanitize(shownPath))}>
					<Monitor {...uiIcon(14)} className={cn("shrink-0 text-subtle", IN_ROOM)} />
					<span className={cn("min-w-8 truncate", IN_ROOM)}>{sanitize(nodeName)}</span>
					{shownBranch && (
						<>
							<Slash />
							<span className={cn("min-w-0 truncate", IN_ROOM)}>{sanitize(shownBranch)}</span>
						</>
					)}
					<Slash />
					{/* Cut at its start: the name of the file is at the end. */}
					<span className="min-w-0 truncate font-mono text-meta text-subtle [direction:rtl]" data-file-path="">
						<bdi>{sanitize(relative)}</bdi>
					</span>
				</span>
				{(!activeAbsent || folderDirty || folderSaving || attentionTabs.length > 0) && (
					<SaveState
						stateRef={stateRef}
						tab={activeFileTab}
						extraTabs={attentionTabs.map((item) => item.tab)}
						extraDirty={folderDirty}
						extraSaving={folderSaving}
						nodeName={sanitize(nodeName)}
						connected={connected}
					/>
				)}
				<span ref={actionsRef} className="ml-auto flex shrink-0 items-center gap-1">
					{!comparing && local.bar}
					{changes.length > 0 && (
						<Button
							type="button"
							size="sm"
							variant="ghost"
							className="shrink-0 gap-1.5 bg-yellow-soft font-medium whitespace-nowrap text-yellow tnum hover:brightness-95 @max-[720px]/file:gap-1 @max-[720px]/file:px-1.5"
							onClick={review}
							{...tip("Changed on disk since you opened it. Show the next change")}
							data-file-changes={changes.length}
						>
							<PenLine {...uiIcon(14)} />
							<span>
								{changes.length}
								<span className={BAR_WORDS}>{changes.length === 1 ? " change" : " changes"}</span>
							</span>
						</Button>
					)}
					{left.length > 0 && !comparing && (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className="@max-[720px]/file:px-1.5"
							onClick={showRemark}
							{...tip(left.length === 1 ? "Show the remark that no agent has yet" : "Show the next remark that no agent has yet")}
							data-file-remark=""
						>
							<MessageSquareMore {...uiIcon(14)} />
							{left.length === 1 ? (
								<span className={BAR_WORDS}>Remark not sent</span>
							) : (
								<span>
									{left.length}
									<span className={BAR_WORDS}> remarks not sent</span>
								</span>
							)}
						</Button>
					)}
					{!narrowBar && toolbar && (
						<span ref={toolbarWrapRef} className="inline-flex shrink-0 items-center">
							{toolbar}
						</span>
					)}
					{hasHistory && (
						<PopoverTrigger
							render={
								<IconButton
									ref={historyTriggerRef}
									type="button"
									label="History"
									size="icon-sm"
									variant="ghost"
									{...tip("History")}
									className="data-popup-open:bg-active data-popup-open:text-ink"
									data-file-history-trigger=""
								/>
							}
						>
							<Clock {...uiIcon()} />
						</PopoverTrigger>
					)}
					<DropdownMenu>
						<DropdownMenuTrigger
							aria-label="More"
							{...tip("More")}
							data-file-menu=""
							render={<Button type="button" variant="ghost" size="icon-sm" />}
						>
							<MoreHorizontal {...uiIcon()} />
						</DropdownMenuTrigger>
						<DropdownMenuContent
							align="end"
							className="min-w-[200px]"
							finalFocus={() => {
								if (!menuToCanvas.current) return true;
								menuToCanvas.current = false;
								liveHandle()?.focus();
								return false;
							}}
						>
							{MenuItems && part("the document menu", <MenuItems {...shown} toCanvas={() => (menuToCanvas.current = true)} />)}
							{changes.length > 0 && (
								<DropdownMenuItem onClick={() => setListOpen(true)} data-list-changes="">
									<DropdownMenuIcon>
										<ListChecks {...uiIcon()} />
									</DropdownMenuIcon>
									All changes
								</DropdownMenuItem>
							)}
							{hasHistory && (
								<DropdownMenuItem
									onClick={() => {
										setListOpen(false);
										local.showHistory();
									}}
									data-file-history=""
								>
									History
								</DropdownMenuItem>
							)}
							{onShowDiff && (
								<DropdownMenuItem onClick={onShowDiff} data-file-diff="">
									<DropdownMenuIcon>
										<GitCompare {...uiIcon()} />
									</DropdownMenuIcon>
									Show git diff
								</DropdownMenuItem>
							)}
							<DropdownMenuItem onClick={() => void copyText(shownPath)} data-file-copy-path="">
								<DropdownMenuIcon>
									<Copy {...uiIcon()} />
								</DropdownMenuIcon>
								Copy path
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							<DropdownMenuItem onClick={onOpenCode} data-open-as-code="">
								<DropdownMenuIcon>
									<Code {...uiIcon()} />
								</DropdownMenuIcon>
								Open as code
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</span>
			</div>
			{narrowBar && toolbar && (
				<div className="flex h-11 shrink-0 items-center overflow-x-auto border-b border-line px-3" data-file-toolbar-row="">
					{toolbar}
				</div>
			)}
			{!activeAbsent && <DocumentDiskBar tab={activeFileTab} store={store} nodeName={sanitize(nodeName)} connected={connected} />}
			{isFolder && (folderNotice || otherAttention.length > 0) && (
				<div
					role="alert"
					className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-yellow-soft px-4 py-2 text-ui text-ink"
					data-folder-attention=""
				>
					<p className="min-w-0 flex-1 basis-[240px]">
						{folderNotice
							? sanitize(folderNotice)
							: otherAttention.length === 1
								? `${sanitize(otherAttention[0]!.path)} needs attention.`
								: `${otherAttention.length} other files in this folder need attention.`}
					</p>
					{otherAttention.map((item) => (
						<Button
							key={item.tab.key}
							type="button"
							size="sm"
							variant="outline"
							onClick={() => jumpToFolderFile(item.path)}
							data-folder-attention-jump={item.path}
						>
							Show {sanitize(item.path)}
						</Button>
					))}
				</div>
			)}
			{codeNotice}
			{comparing ? (
				renderComparison ? (
					renderComparison(activeFileTab)
				) : (
					comparison
				)
			) : (
				<div className="@container relative flex min-h-0 min-w-0 flex-1">
					{Sidebar && sidebar?.open && (
						<aside
							aria-label="Files and outline"
							className="flex w-[208px] shrink-0 flex-col border-r border-line bg-page"
							data-document-sidebar={modeType}
						>
							<div className="flex h-11 shrink-0 items-center px-4">
								<h2 className="min-w-0 flex-1 truncate text-meta text-subtle">
									{isFolder ? "Files" : (typeInfo(modeType)?.sidebarHeading ?? "Files")}
								</h2>
							</div>
							{part("the document sidebar", <Sidebar key={local.preview ? "proposed" : "current"} {...shown} />)}
						</aside>
					)}
					<div
						className="group/canvas @container relative flex min-h-0 min-w-0 flex-1 flex-col"
						data-document-canvas-area=""
						onKeyDownCapture={local.onKeyDownCapture}
					>
						{historyPreview && (
							<div
								className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-soft px-4 py-1.5"
								data-version-preview={historyPreview.entry.id}
								data-local-version-preview=""
							>
								<VersionStepper
									olderDisabled={localOlderDisabled}
									newerDisabled={localNewerDisabled}
									onOlder={() => void stepLocalHistory(1)}
									onNewer={() => void stepLocalHistory(-1)}
								>
									<Button
										type="button"
										size="sm"
										variant="ghost"
										className="min-w-0 flex-1 justify-start gap-1 px-1.5 text-muted"
										data-version-picker=""
										onClick={() => local.showHistory()}
									>
										<span className="min-w-0 truncate">
											Version: <span className="font-medium text-ink">{historyPreview.title}</span>
										</span>
										<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" />
									</Button>
								</VersionStepper>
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
								<Button type="button" size="sm" variant="ghost" onClick={closeHistoryPreview} data-close-version="">
									Back to current
								</Button>
								{historyView === "preview" && (
									<Button
										type="button"
										size="sm"
										variant="primary"
										disabled={historyRestoring || readOnly || historyPreview.binary}
										onClick={() => void restoreLocalPreview()}
										data-restore-version=""
									>
										{historyRestoring ? "Restoring…" : "Restore this version"}
									</Button>
								)}
							</div>
						)}
						{!historyPreview && <OnlyHere session={session} readOnly={false} onEmpty={() => liveHandle()?.focus()} />}
						{historyPreview && historyView === "diff" ? (
							<div className="relative flex min-h-0 min-w-0 flex-1 flex-col" data-local-history-diff-area="">
								<LocalHistoryDiff
									oldText={historyPreview.content}
									currentText={currentLocalText}
									title={historyPreview.title}
									readOnly={readOnly}
									restoring={historyRestoring}
									onRestore={() => void restoreLocalPreview()}
									binary={historyPreview.binary}
								/>
							</div>
						) : (
							<div
								ref={canvas}
								className="relative flex min-h-0 min-w-0 flex-1 flex-col"
								onCompositionStart={onCompositionStart}
								// It can go on after the window was left and entered again, without a new start.
								onCompositionUpdate={onCompositionStart}
								onCompositionEnd={onCompositionEnd}
								onBlur={onCompositionEnd}
								data-document-canvas={modeType}
							>
								{historyPreview ? (
									historyPreview.binary ? (
										<div className="min-h-0 flex-1 overflow-auto p-4" data-local-history-text="" data-history-binary="">
											<p className="px-4 py-6 text-center text-talk text-muted">{BINARY_VERSION_NOTE}</p>
										</div>
									) : historyPreviewShown ? (
										part("the document", <Canvas key={`history-${historyPreview.entry.id}`} {...historyPreviewShown} />)
									) : (
										<div className="min-h-0 flex-1 overflow-auto p-4" data-local-history-text="">
											<pre className="whitespace-pre-wrap font-mono text-ui text-ink">{historyPreview.content}</pre>
										</div>
									)
								) : (
									part("the document", <Canvas key={local.preview ? "proposed" : "current"} {...shown} />)
								)}
							</div>
						)}
						{!historyPreview && writing && (
							<FileRemark
								key={writing.key}
								remarks={remarks}
								at={{
									anchor: writing.anchor,
									label: writing.anchor.label,
									quote: writing.anchor.quote,
									rect: () => rectOfRemark((writing.id && placeOf(writing.id)) || writing.anchor),
								}}
								known={waiting.find(({ id }) => id === writing.id)}
								revision={layoutRevision}
								blocked={agents ? undefined : NO_AGENT}
								footer={agents && <AgentChoice agents={agents} {...(target ? { targetId: target.id } : {})} onChoose={setChosen} />}
								fieldRef={remarkField}
								onWrite={(id) => setWriting((now) => now && { ...now, id })}
								onSend={sendRemark}
								onClose={() => {
									setWriting(null);
									liveHandle()?.focus();
								}}
							/>
						)}
						{!historyPreview && !local.preview && !writing && selection && (
							<SelectionActions
								selection={selection}
								revision={layoutRevision}
								canComment={false}
								onComment={() => {}}
								onAsk={startRemark}
								{...(SelectionTools
									? { tools: part("the formatting", <SelectionTools {...shown} />), onLeave: () => liveHandle()?.focus() }
									: {})}
							/>
						)}
						{!historyPreview && local.cards}
						{notice && (
							<div
								role={notice.tone === "error" ? "alert" : "status"}
								className={cn(
									"absolute left-1/2 z-30 flex max-w-[min(480px,calc(100%-32px))] -translate-x-1/2 items-center gap-2 rounded-sm border border-menu-line bg-float py-1.5 pr-1.5 pl-3 text-ui text-ink shadow-float group-has-[[data-problems],[data-problem-failure]]/canvas:top-4 group-has-[[data-problems],[data-problem-failure]]/canvas:bottom-auto",
									inlineStatus ? "bottom-10" : "bottom-4",
								)}
								data-document-notice={notice.tone}
							>
								<span className={cn("min-w-0 break-words", notice.tone === "error" && "text-red")}>{sanitize(notice.message)}</span>
								{notice.undo && (
									<Button ref={undoButton} type="button" size="sm" variant="ghost" onClick={notice.undo}>
										Undo
									</Button>
								)}
								<IconButton
									type="button"
									label="Dismiss"
									size="icon-xs"
									variant="ghost"
									className="rounded-xs"
									onClick={() => setNotice(null)}
								>
									<X {...uiIcon()} />
								</IconButton>
							</div>
						)}
						{!historyPreview && inlineStatus}
					</div>
					{listOpen && (
						<UndoKeys session={session} disabled={readOnly}>
							<SidePanel label="Changes on disk" name="changes" onClose={() => setListOpen(false)}>
								<FileChangesList
									session={session}
									activeId={activeChange}
									readOnly={readOnly}
									showPlace={isFolder}
									onHistory={actions.showHistory}
									onActivate={reveal}
									notify={notify}
								/>
							</SidePanel>
						</UndoKeys>
					)}
				</div>
			)}
			{portedStatus}
			</div>
			{local.historyOpen && (
				<PopoverContent
					anchor={historyTriggerRef}
					side="bottom"
					align="end"
					sideOffset={6}
					finalFocus={() => true}
					className="surface-popover flex max-h-[min(440px,var(--available-height,440px))] w-[min(320px,calc(100vw-24px))] flex-col p-0"
					data-history-popover=""
					data-local-history-popover=""
				>
					<LocalHistoryPanel
						controller={controller}
						state={historyState}
						capability={historyCapable}
						recent={local.recentDecisions}
						shownId={historyPreview?.entry.id ?? historyPreviewWanted}
						onShow={(entry) => void showLocalEntry(entry)}
					/>
				</PopoverContent>
			)}
		</Popover>
	);
}

/**
 * In a narrow group of tabs the bar gives up the machine and the branch, and the words beside a sign: what is left is the
 * file, whether it is saved, and the signs/numbers of what waits. A button of the bar puts its words into `BAR_WORDS`.
 */
const IN_ROOM = "@max-[720px]/file:hidden";
const BAR_WORDS = "@max-[720px]/file:sr-only";

const Slash = () => (
	<span aria-hidden="true" className={cn("shrink-0 text-meta text-subtle", IN_ROOM)}>
		/
	</span>
);

function SaveState({
	stateRef,
	tab,
	extraTabs = [],
	extraDirty = false,
	extraSaving = false,
	nodeName,
	connected,
}: {
	stateRef: RefObject<HTMLSpanElement | null>;
	tab: FileTab;
	extraTabs?: readonly FileTab[];
	extraDirty?: boolean;
	extraSaving?: boolean;
	nodeName: string;
	connected: boolean;
}) {
	const all = extraTabs.length > 0 ? [tab, ...extraTabs] : [tab];
	const dirty = extraDirty || all.some(isDirty);
	const waiting = all.some((item) => item.disk !== undefined || item.document?.unreadable !== undefined);
	const saveError = all.find((item) => item.saveError !== undefined)?.saveError;
	const saving = extraSaving || all.some((item) => item.saving);
	/** `rest` is for a bar with room. */
	const [state, words, rest = ""] = !connected
		? dirty
			? ["offline", "Not saved", `: ${nodeName} is offline`]
			: ["offline", "Offline", `: ${nodeName}`]
		: waiting
			? ["waiting", "Not saved"]
			: saveError
				? ["failed", "Not saved", `: ${sanitize(saveError)}`]
				: dirty || saving
					? ["saving", "Saving…"]
					: ["saved", "Saved", ` on ${nodeName}`];
	const waits = state === "waiting" || (state === "offline" && dirty);
	return (
		<span
			ref={stateRef}
			role="status"
			className={cn(
				"min-w-0 shrink truncate text-meta @max-[720px]/file:shrink-0",
				state === "saved" && "@max-[560px]/file:sr-only",
				state === "failed" ? "text-red" : waits ? "text-yellow" : "text-subtle",
			)}
			{...tip(words! + rest)}
			data-file-state={state}
		>
			{words}
			<span className={BAR_WORDS}>{rest}</span>
		</span>
	);
}

/** Who gets the remark. Agents of other nodes are listed, so that nobody looks for them, but have no such file. */
function AgentChoice({ agents, targetId, onChoose }: { agents: FileAgents; targetId?: string; onChoose: (id: string) => void }) {
	const target = agents.targets.find((each) => each.id === targetId);
	const name = target ? sanitize(target.label) : "New agent";
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				aria-label={`For ${name}. Choose another agent`}
				data-remark-receiver={target?.id ?? ""}
				render={<Button type="button" size="xs" variant="ghost" className="-ml-1 max-w-full rounded-xs text-meta" />}
			>
				<span className="min-w-0 truncate">For {name}</span>
				<ChevronDown {...uiIcon(14)} className="shrink-0" />
			</DropdownMenuTrigger>
			<DropdownMenuContent side="bottom" align="start" className="max-w-[320px] min-w-[232px]" aria-label="Agents">
				{agents.targets.length === 0 && <DropdownMenuItem disabled>No agent session is connected</DropdownMenuItem>}
				{agents.targets.map((each) => (
					<DropdownMenuItem
						key={each.id}
						disabled={each.disabledReason !== undefined}
						onClick={() => onChoose(each.id)}
						className={cn(each.disabledReason !== undefined && "h-auto items-start py-1")}
						data-remark-receiver-option={each.id}
					>
						<DropdownMenuIcon>
							{each.id === target?.id ? <Check {...uiIcon()} /> : each.mark ? <StatusGlyph mark={each.mark} size={14} /> : null}
						</DropdownMenuIcon>
						{each.disabledReason !== undefined ? (
							<span className="min-w-0">
								<span className="block truncate">{sanitize(each.label)}</span>
								<span className="block text-meta whitespace-normal text-muted">{each.disabledReason}</span>
							</span>
						) : (
							<>
								<span className="min-w-0 truncate">{sanitize(each.label)}</span>
								{each.detail && <DropdownMenuHint className="ml-auto">{each.detail}</DropdownMenuHint>}
							</>
						)}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
