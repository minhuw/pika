import {
	measureElement as defaultMeasureElement,
	observeElementOffset as defaultObserveElementOffset,
	elementScroll,
	useVirtualizer,
} from "@tanstack/react-virtual";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
	type KeyboardEvent,
	type MutableRefObject,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { FileTypeIcon } from "../components/FileTypeIcon";
import { Icon, uiIcon } from "../components/icons";
import { LateAction, lateDetail, lateTitle } from "../components/LateFailure";
import { Button, Callout, cn, Pressable } from "../components/ui";
import { SegmentedControl } from "../components/ui/segmented-control";
import type { DocumentMachines } from "../documents/host";
import type { OpenFileProps } from "../documents/OpenFile";
import { copyText } from "../lib/clipboard";
import { keepLoading, late } from "../lib/late";
import { onDemand, useLate, whenIdle } from "../lib/onDemand";
import { readLocal, writeLocal } from "../lib/storage";
import type { Theme } from "../lib/theme";
import type { CodeEditorSelection, DiffControl } from "./CodeEditor";
import { CHANGE_GROUPS, type Change, type ChangeGroup, type ChangesSnapshot, type ChangesStore, changeMode } from "./changes";
import { isMenuKey, type MenuAnchor, type MenuEntry, menuAtPointer, menuBelow, useMenu } from "./chrome/Menu";
import { tip } from "./chrome/Tooltips";
import { homePath } from "./client";
import { type DirEntry, sanitize } from "./contract";
import { DocumentDiskBar } from "./DocumentDiskBar";
import { isDocumentPath } from "./document-text";
import type { DiffTab, EditorStore, EditorTab, FileTab, FileViewKind, LspTargetTab } from "./editor";
import { baseName, dirName, joinPath, type NodeFiles, READ_LIMIT_LABEL } from "./files";
import { ReviewCopies } from "./ReviewCopies";
import { FileTree, type TreeSnapshot, visibleEntries } from "./tree";
import { applyDiffHunkRevert, DiffHunkInlineControls, InlineReviewNoteComposer, ReviewNoteTrigger } from "./workspace/DiffReviewControls";
import type { FileAgents } from "./workspace/fileAgents";
import { LspTargetHeader } from "./workspace/LspTargetView";
import { computeDiffHunks, type DiffHunk, type ReviewComment } from "./workspace/reviewComments";
import type { CodeContextSelection } from "./workspace/surfaceContext";

/**
 * Workspace's file views (NODE.md §4 "Files"): the explorer's tree under a project, git's changes, and the body
 * of an editor tab (a file in Monaco, or a diff) as the workspace's tab groups show it.
 */

// Monaco and its worker are the page's largest chunk; they load with the first open tab.
let pruneLoadedModels: ((scope: string, open: ReadonlySet<string>) => void) | undefined;
const codeEditor = late(() =>
	import("./CodeEditor").then((mod) => {
		if (Object.hasOwn(mod, "pruneModels") && typeof mod.pruneModels === "function") {
			pruneLoadedModels = mod.pruneModels;
		}
		return mod;
	}),
);
const monacoOffline = late(() => import("./monaco/offline"));
const CodeEditor = onDemand(() => codeEditor().then((mod) => mod.default), <EditorLoading />, { name: "The code editor" });

/**
 * Fetches the code editor once a document is shown and the browser is idle, so that "Open as code" works without a
 * connection. Nobody asked for it, so a failure says nothing, and it is left out where the owner saves data.
 */
function fetchCodeEditorEarly(): (() => void) | undefined {
	if ((navigator as { connection?: { saveData?: boolean } }).connection?.saveData) return;
	let stop = whenIdle(() => {
		stop = keepLoading(
			() =>
				codeEditor()
					.then(monacoOffline)
					.then((mod) => mod.prepareOffline()),
			(error) => console.debug("pika: the code editor was not fetched early", error),
		);
	});
	return () => stop();
}

/** Drops Monaco models for tabs no longer open in `scope` (a no-op until the editor chunk has loaded). */
export function pruneCodeEditorModels(scope: string, open: ReadonlySet<string>): void {
	pruneLoadedModels?.(scope, open);
}

// ProseMirror and Yjs load with the first document.
const OpenFile = onDemand(() => import("../documents/OpenFile").then((module) => module.default), <EditorLoading />, {
	name: "The document editor",
});

const FILE_VIEW_KEY = "pika-file-view";
/** Markdown opens as a document, unless the owner chose code the last time. */
export const showsDocument = (tab: FileTab): boolean => isDocumentPath(tab.path) && (tab.view ?? readLocal(FILE_VIEW_KEY)) !== "code";
function chooseView(store: EditorStore, key: string, view: FileViewKind): void {
	writeLocal(FILE_VIEW_KEY, view);
	store.setView(key, view);
}

const noop = () => () => {};
const EMPTY_TREE: TreeSnapshot = { root: "", expanded: new Set(), dirs: new Map() };
const getEmptyTree = (): TreeSnapshot => EMPTY_TREE;

function useTree(tree: FileTree | undefined): TreeSnapshot {
	return useSyncExternalStore(tree?.subscribe ?? noop, tree?.getSnapshot ?? getEmptyTree);
}

const LOADING_CHANGES: ChangesSnapshot = { status: "loading" };
const getLoadingChanges = (): ChangesSnapshot => LOADING_CHANGES;

export function useChanges(changes: ChangesStore | undefined): ChangesSnapshot {
	return useSyncExternalStore(changes?.subscribe ?? noop, changes?.getSnapshot ?? getLoadingChanges);
}

export function usePageVisible(): boolean {
	return useSyncExternalStore(
		(listener) => {
			document.addEventListener("visibilitychange", listener);
			return () => document.removeEventListener("visibilitychange", listener);
		},
		() => document.visibilityState === "visible",
	);
}

/** A diff tab's title words: what it compares. */
export const diffKind = (tab: Pick<DiffTab, "mode">): string =>
	tab.mode === "staged" ? "staged" : tab.mode === "untracked" ? "new" : "changes";

const SIZE = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const bytes = (size: number) =>
	size < 1024 ? `${size} bytes` : size < 1024 * 1024 ? `${SIZE.format(size / 1024)} KiB` : `${SIZE.format(size / 1024 / 1024)} MiB`;

/** How a file opens from the explorer: a preview tab on one click, a tab kept for good on two. */
export type OpenHow = "preview" | "open";

export interface ExplorerProps {
	/** Undefined while the node is not connected. */
	files: NodeFiles | undefined;
	home: string;
	/** The tree's root, and the roots to pick from: the node's worktrees, each named (cleaned for display). */
	root: string;
	roots: readonly { path: string; label: string }[];
	onRoot: (root: string) => void;
	hidden: boolean;
	onHidden: (hidden: boolean) => void;
	/** The file the focused group shows, marked in the tree. */
	activePath?: string;
	onOpenFile: (path: string, how: OpenHow) => void;
	/** Pins the chosen file or folder path as a context chip in the active chat. */
	onAddToChat?: (path: string) => void;
}

export type FlatTreeRow =
	| { kind: "unwatched"; key: string; dir: string; depth: number }
	| { kind: "loading"; key: string; dir: string; depth: number }
	| { kind: "error"; key: string; dir: string; depth: number; error: string }
	| { kind: "empty"; key: string; dir: string; depth: number; onlyDotfiles: boolean }
	| { kind: "dir"; key: string; dir: string; depth: number; path: string; entry: DirEntry; open: boolean }
	| { kind: "file"; key: string; dir: string; depth: number; path: string; entry: DirEntry; open: false }
	| { kind: "truncated"; key: string; dir: string; depth: number; count: number };

const TREE_ROW_HEIGHT = 28;
const TREE_NOTICE_HEIGHT = 40;
const TREE_OVERSCAN = 12;

function estimateTreeRow(row: FlatTreeRow | undefined): number {
	if (!row) return TREE_ROW_HEIGHT;
	if (row.kind === "unwatched" || row.kind === "error" || row.kind === "truncated") return TREE_NOTICE_HEIGHT;
	return TREE_ROW_HEIGHT;
}

/** Flattens the currently expanded visible tree entries under `root` in deterministic display order. */
export function flattenFileTree(view: TreeSnapshot, root: string, hidden: boolean): FlatTreeRow[] {
	const rows: FlatTreeRow[] = [];
	const visited = new Set<string>();

	const visit = (dir: string, depth: number) => {
		if (visited.has(dir)) return;
		visited.add(dir);

		const listing = view.dirs.get(dir);
		if (!listing || listing.status === "loading") {
			rows.push({ kind: "loading", key: `loading:${dir}`, dir, depth });
			return;
		}
		if (listing.status === "failed") {
			rows.push({ kind: "error", key: `error:${dir}`, dir, depth, error: listing.error ?? "" });
			return;
		}
		if (depth === 0 && !listing.watched) {
			rows.push({ kind: "unwatched", key: `unwatched:${dir}`, dir, depth });
		}
		const entries = visibleEntries(listing.entries, hidden);
		if (entries.length === 0) {
			rows.push({ kind: "empty", key: `empty:${dir}`, dir, depth, onlyDotfiles: listing.entries.length > 0 });
		}
		for (const entry of entries) {
			const path = joinPath(dir, entry.name);
			const open = view.expanded.has(path);
			const folder = entry.kind === "dir" || (entry.kind === "symlink" && open);
			if (folder) {
				rows.push({ kind: "dir", key: `entry:${path}`, dir, depth, path, entry, open });
			} else {
				rows.push({ kind: "file", key: `entry:${path}`, dir, depth, path, entry, open: false });
			}
			if (open) {
				visit(path, depth + 1);
			}
		}
		if (listing.truncated) {
			rows.push({ kind: "truncated", key: `truncated:${dir}`, dir, depth, count: listing.entries.length });
		}
	};

	visit(root, 0);
	return rows;
}

type ViewportMode = "pending" | "virtualized" | "fallback";

function useViewportMode(element: HTMLElement | null): ViewportMode {
	const [mode, setMode] = useState<ViewportMode>("pending");
	useLayoutEffect(() => {
		if (!element) return;
		const measure = () => {
			const next: ViewportMode = element.clientHeight > 0 && element.clientWidth > 0 ? "virtualized" : "fallback";
			setMode((current) => (current === next ? current : next));
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [element]);
	return mode;
}

/** The explorer: a folder picker over the node's worktrees, and the tree under the folder picked. */
export function Explorer(props: ExplorerProps) {
	const { files, root, hidden } = props;
	const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
	const expandedRef = useRef<{ root: string; dirs: ReadonlySet<string> }>({ root, dirs: new Set() });
	const [tree, setTree] = useState<FileTree | undefined>(undefined);
	useEffect(() => {
		if (!files) {
			setTree(undefined);
			return;
		}
		const initialExpanded = expandedRef.current.root === root ? expandedRef.current.dirs : [];
		const next = new FileTree(files, root, initialExpanded);
		setTree(next);
		return () => {
			next.dispose();
		};
	}, [files, root]);
	useEffect(() => {
		if (scrollEl) scrollEl.scrollTop = 0;
	}, [root, scrollEl]);
	const activeTree = tree && tree.files === files && tree.root === root ? tree : undefined;
	const treeView = useTree(activeTree);
	useEffect(() => {
		if (treeView.root === root) {
			expandedRef.current = { root, dirs: treeView.expanded };
		}
	}, [root, treeView]);

	const entryMenu = useMenu();
	const rootMenu = useMenu();
	/** A tree item's context menu: open (or fold), copy its path absolute or under the folder, refresh a folder. */
	const onEntryMenu = (path: string, kind: string, folder: boolean, at: { anchor: MenuAnchor }) => {
		const relative = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
		const items: MenuEntry[] = [
			folder
				? {
						id: "toggle",
						label: treeView.expanded.has(path) ? "Collapse" : "Expand",
						icon: "fold",
						run: () => void activeTree?.toggle(path),
					}
				: { id: "open", label: "Open", icon: "file", run: () => void openEntry(path, kind, "open") },
			"separator",
			...(props.onAddToChat
				? [
						{ id: "add-to-chat", label: "Add to Chat", icon: "chatPlus" as const, run: () => props.onAddToChat?.(path) },
						"separator" as const,
					]
				: []),
			{ id: "copy-path", label: "Copy Path", icon: "copy", run: () => void copyText(path) },
			{ id: "copy-relative", label: "Copy Relative Path", icon: "copy", run: () => void copyText(relative) },
			...(folder
				? (["separator", { id: "refresh", label: "Refresh", icon: "restart", run: () => void activeTree?.refresh(path) }] as MenuEntry[])
				: []),
		];
		entryMenu.open({ ...at, items, label: baseName(path), attrs: { "data-tree-menu": path } });
	};

	const openEntry = async (path: string, kind: string, how: OpenHow) => {
		if (kind === "dir") return how === "preview" ? activeTree?.toggle(path) : undefined;
		// A symlink may name a directory: list it if it is one.
		if (
			kind === "symlink" &&
			files &&
			(await files.readDir(path).then(
				() => true,
				() => false,
			))
		)
			return how === "preview" ? activeTree?.toggle(path) : undefined;
		props.onOpenFile(path, how);
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-explorer="">
			<div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-line px-2">
				<Pressable
					type="button"
					variant="row"
					className="h-7 min-w-0 flex-1 gap-1.5 rounded-xs px-1.5 text-ui font-medium hover:bg-hover"
					aria-haspopup="menu"
					aria-expanded={rootMenu.openFor === "Folder"}
					aria-label={`Folder: ${homePath(sanitize(root), props.home)}`}
					onClick={(event) => {
						if (rootMenu.openFor === "Folder") return rootMenu.close();
						const known = props.roots.some((item) => item.path === root);
						const items: MenuEntry[] = [
							...(known ? [] : [{ id: `root:${root}`, label: homePath(sanitize(root), props.home), checked: true, run: () => {} }]),
							...props.roots.map((item) => ({
								id: `root:${item.path}`,
								label: item.label,
								hint: homePath(sanitize(item.path), props.home),
								checked: item.path === root,
								run: () => props.onRoot(item.path),
							})),
						];
						rootMenu.open({ ...menuBelow(event.currentTarget), items, label: "Folder", attrs: { "data-root-menu": "" } });
					}}
					{...tip("Show another folder")}
					data-file-root={root}
				>
					<Icon name="folder" {...uiIcon(14)} className="shrink-0 text-muted" />
					<span className="min-w-0 flex-1 truncate">{homePath(sanitize(root), props.home)}</span>
					<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" />
				</Pressable>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className={cn("px-1.5", hidden && "text-ink")}
					aria-pressed={hidden}
					{...tip(hidden ? "Hide dotfiles" : "Show dotfiles")}
					onClick={() => props.onHidden(!hidden)}
					data-show-hidden=""
				>
					<Icon name="eye" {...uiIcon(14)} />
					<span className="sr-only">Show dotfiles</span>
				</Button>
			</div>
			<ReviewCopies files={files} open={(path) => props.onOpenFile(path, "open")} />
			<div
				ref={setScrollEl}
				className="min-h-0 flex-1 overflow-auto"
				role="tree"
				aria-label={`Files in ${baseName(root)}`}
				data-file-tree={root}
				data-scroll-pane=""
			>
				{files ? (
					<VirtualizedFileTree
						scrollEl={scrollEl}
						tree={activeTree}
						view={treeView}
						root={root}
						hidden={hidden}
						activePath={props.activePath}
						onOpen={(path, kind, how) => void openEntry(path, kind, how)}
						onMenu={onEntryMenu}
					/>
				) : (
					<p className="p-3 text-talk text-muted">Not connected.</p>
				)}
			</div>
			{entryMenu.menu}
			{rootMenu.menu}
		</div>
	);
}

/** git's changes under `root`: each opens its diff (a conflict, its file). */
export function ChangesPanel({
	connected,
	root,
	view,
	home,
	activeKey,
	onOpen,
	onRefresh,
}: {
	connected: boolean;
	root: string;
	view: ChangesSnapshot;
	home: string;
	activeKey?: string;
	onOpen: (change: Change) => void;
	onRefresh: () => void;
}) {
	const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
	return (
		<div ref={setScrollEl} className="min-h-0 flex-1 overflow-auto" data-changes={root}>
			{connected ? (
				<ChangesList view={view} home={home} activeKey={activeKey} onOpen={onOpen} onRefresh={onRefresh} scrollEl={scrollEl} />
			) : (
				<p className="p-3 text-talk text-muted">Not connected.</p>
			)}
		</div>
	);
}

export interface EditorTabBodyProps {
	/** The node, which scopes Monaco's models. */
	node: string;
	nodeName: string;
	home: string;
	store: EditorStore;
	tab: EditorTab;
	/** Every editor key open on the node; Monaco drops the models of others. */
	keys: readonly string[];
	/** The node is not connected now. */
	offline?: boolean;
	/** The node is too old for files that save by themselves. */
	codeOnly?: boolean;
	/** Opened inside Code mode, where `CodeStatusBar` owns the bottom line. */
	codeShell?: boolean;
	/** Whether this pane is the focused split group; shared status-bar ownership belongs to it. */
	activePane?: boolean;
	theme: Theme;
	/** Optional tab-group ID for split-aware LSP navigation. */
	sourceGroupId?: string;
	diffInline: boolean;
	onDiffInline: (inline: boolean) => void;
	/** The buffer changed: an edited preview is kept. */
	onEdit?: (key: string) => void;
	/** Emits non-empty Monaco selection (or null) for Composer Context Chips. */
	onSelectionChange?: (selection: CodeEditorSelection | null) => void;
	/** Explicit Cursor-style Add to Chat (selection or active file). */
	onAddToChat?: (selection: CodeContextSelection) => void;
	/** Explicit Cursor-style Add to New Chat. */
	onAddToNewChat?: (selection: CodeContextSelection) => void;
	/** Opens Workspace Search pre-filled with the word/selection under cursor. */
	onFindInFiles?: (query: string) => void;
	/** Adds a batched inline review comment from a diff tab. */
	onAddReviewComment?: (comment: ReviewComment) => void;
	/** Refreshes git changes after a single-hunk revert writes to disk. */
	onRefreshChanges?: () => void;
	/** For a file in the document editor: its worktree, the agents a remark can go to, and the diff against git. */
	worktree?: { path: string; branch?: string };
	fileAgents?: FileAgents;
	machines?: DocumentMachines;
	appSidebarVisible?: boolean;
	onShowDiff?: () => void;
}

/** The diffs on screen, by `(node, tab key)`, for the diff shortcuts: the one focus is in moves. */
const DIFFS = new Map<string, DiffControl>();
const diffEntryKey = (node: string, key: string) => `${node}\0${key}`;

/** The diff that `element` (focus, usually) is in. */
export function diffControlAt(element: Element | null): DiffControl | undefined {
	const host = element?.closest("[data-diff-view]");
	const key = host?.getAttribute("data-diff-view");
	if (!key) return undefined;
	const node = host?.getAttribute("data-diff-node");
	return node !== null && node !== undefined ? DIFFS.get(diffEntryKey(node, key)) : DIFFS.get(key);
}

/** One editor tab's body in its group: the file in Monaco with its status, or a diff. Cmd/Ctrl-S saves it. */
export function EditorTabBody(props: EditorTabBodyProps) {
	const { node, tab, store, keys } = props;
	const diffControl = useRef<DiffControl | null>(null);
	const [diffChanges, setDiffChanges] = useState<number>();
	const diffKey = diffEntryKey(node, tab.key);
	const openKey = JSON.stringify(keys);
	const openRef = useRef(keys);
	openRef.current = keys;
	useEffect(() => () => void DIFFS.delete(diffKey), [diffKey]);
	useEffect(() => {
		pruneCodeEditorModels(node, new Set(openRef.current));
	}, [node, openKey]);
	return (
		<div
			className="flex min-h-0 min-w-0 flex-1 flex-col"
			data-editor-body={tab.key}
			onKeyDown={(event) => {
				// Cmd/Ctrl-S anywhere in the tab saves it (no-op for read-only lsp-target/diff tabs), never opening browser save.
				if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
					event.preventDefault();
					if (tab.kind === "file") void store.save(tab.key);
				}
			}}
		>
			<TabBody
				{...props}
				diffChanges={diffChanges}
				onDiff={(control) => {
					diffControl.current = control;
					if (control) DIFFS.set(diffKey, control);
					else DIFFS.delete(diffKey);
					setDiffChanges(control?.changes);
				}}
				diffControl={diffControl}
			/>
		</div>
	);
}

function VirtualizedFileTree({
	scrollEl,
	tree,
	view,
	root,
	hidden,
	activePath,
	onOpen,
	onMenu,
}: {
	scrollEl: HTMLDivElement | null;
	tree: FileTree | undefined;
	view: TreeSnapshot;
	root: string;
	hidden: boolean;
	activePath?: string;
	onOpen: (path: string, kind: string, how: OpenHow) => void;
	onMenu: (path: string, kind: string, folder: boolean, at: { anchor: MenuAnchor }) => void;
}) {
	"use no memo";
	const rows = useMemo(() => flattenFileTree(view, root, hidden), [view, root, hidden]);
	const mode = useViewportMode(scrollEl);
	const virtualized = mode === "virtualized";

	const virtualizer = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scrollEl,
		estimateSize: (index) => estimateTreeRow(rows[index]),
		overscan: TREE_OVERSCAN,
		getItemKey: (index) => rows[index]?.key ?? index,
		initialOffset: () => scrollEl?.scrollTop ?? 0,
		observeElementOffset: (instance, cb) => {
			const el = instance.scrollElement;
			if (el) {
				const maxOffset = Math.max(0, el.scrollHeight - el.clientHeight);
				const current = Math.min(el.scrollTop, maxOffset);
				if (current > 0) cb(current, false);
			}
			return defaultObserveElementOffset(instance, cb);
		},
		scrollToFn: (offset, options, instance) => {
			const el = instance.scrollElement;
			const target = offset + (options.adjustments ?? 0);
			if (el && Math.abs(el.scrollTop - target) < 0.5) return;
			elementScroll(offset, options, instance);
		},
		measureElement: (element, entry, instance) => {
			const measured = defaultMeasureElement(element, entry, instance);
			if (measured > 0) return measured;
			return estimateTreeRow(rows[instance.indexFromElement(element)]);
		},
		enabled: virtualized,
	});
	const virtualItems = virtualized ? virtualizer.getVirtualItems() : [];

	const focusEntryIndex = useCallback(
		(targetIndex: number) => {
			const target = rows[targetIndex];
			if (!target || (target.kind !== "dir" && target.kind !== "file")) return;
			if (virtualized) virtualizer.scrollToIndex(targetIndex, { align: "auto" });
			const focusNow = () => {
				if (!scrollEl) return false;
				const match = [...scrollEl.querySelectorAll<HTMLElement>("[data-tree-entry]")].find(
					(node) => node.getAttribute("data-tree-entry") === target.path,
				);
				match?.focus();
				return Boolean(match);
			};
			if (!focusNow()) {
				requestAnimationFrame(() => {
					focusNow();
				});
			}
		},
		[rows, scrollEl, virtualized, virtualizer],
	);

	const findNextEntryIndex = (from: number, delta: 1 | -1): number => {
		for (let i = from + delta; i >= 0 && i < rows.length; i += delta) {
			const candidate = rows[i];
			if (candidate && (candidate.kind === "dir" || candidate.kind === "file")) return i;
		}
		return -1;
	};

	const handleTreeKeyDown = (
		event: KeyboardEvent<HTMLButtonElement>,
		row: Extract<FlatTreeRow, { kind: "dir" | "file" }>,
		index: number,
	) => {
		const folder = row.kind === "dir";
		if (isMenuKey(event)) {
			event.preventDefault();
			onMenu(row.path, row.entry.kind, folder, menuBelow(event.currentTarget));
			return;
		}
		switch (event.key) {
			case "ArrowDown": {
				const next = findNextEntryIndex(index, 1);
				if (next >= 0) {
					event.preventDefault();
					focusEntryIndex(next);
				}
				break;
			}
			case "ArrowUp": {
				const prev = findNextEntryIndex(index, -1);
				if (prev >= 0) {
					event.preventDefault();
					focusEntryIndex(prev);
				}
				break;
			}
			case "ArrowRight": {
				if (!folder) break;
				event.preventDefault();
				if (!row.open) {
					tree?.expand(row.path);
				} else {
					const next = findNextEntryIndex(index, 1);
					const nextRow = next >= 0 ? rows[next] : undefined;
					if (nextRow && (nextRow.kind === "dir" || nextRow.kind === "file") && nextRow.depth > row.depth) {
						focusEntryIndex(next);
					}
				}
				break;
			}
			case "ArrowLeft": {
				if (folder && row.open) {
					event.preventDefault();
					tree?.collapse(row.path);
					break;
				}
				if (row.depth > 0) {
					const parentIndex = rows.findIndex((candidate) => candidate.kind === "dir" && candidate.path === row.dir);
					if (parentIndex >= 0) {
						event.preventDefault();
						focusEntryIndex(parentIndex);
					}
				}
				break;
			}
			case "Home": {
				const first = findNextEntryIndex(-1, 1);
				if (first >= 0) {
					event.preventDefault();
					focusEntryIndex(first);
				}
				break;
			}
			case "End": {
				const last = findNextEntryIndex(rows.length, -1);
				if (last >= 0) {
					event.preventDefault();
					focusEntryIndex(last);
				}
				break;
			}
		}
	};

	const renderRow = (row: FlatTreeRow, index: number) => {
		const indent = { paddingLeft: 8 + row.depth * 14 };
		switch (row.kind) {
			case "loading":
				return (
					<div className="flex h-7 items-center text-meta text-muted" style={indent} role="status">
						Loading…
					</div>
				);
			case "error":
				return (
					<div className="py-1 pr-2 text-meta text-red" style={indent} data-tree-error={row.dir}>
						{sanitize(row.error)}{" "}
						<Pressable type="button" className="underline" onClick={() => void tree?.refresh(row.dir)}>
							Retry
						</Pressable>
					</div>
				);
			case "unwatched":
				return (
					<div className="px-2 py-1 text-meta text-muted" data-tree-unwatched="">
						Not watched: changes on the node show after a refresh.{" "}
						<Pressable type="button" className="underline" onClick={() => void tree?.refresh(row.dir)}>
							Refresh
						</Pressable>
					</div>
				);
			case "empty":
				return (
					<div className="flex h-7 items-center text-meta text-muted" style={indent}>
						{row.onlyDotfiles ? "Only dotfiles" : "Empty"}
					</div>
				);
			case "truncated":
				return (
					<div className="py-1 pr-2 text-meta text-muted" style={indent} data-tree-truncated={row.dir}>
						Showing the first {row.count.toLocaleString("en")} entries; the node lists no more of a directory.
					</div>
				);
			case "dir":
			case "file": {
				const folder = row.kind === "dir";
				return (
					<Pressable
						type="button"
						variant="row"
						role="treeitem"
						aria-level={row.depth + 1}
						aria-expanded={folder ? row.open : undefined}
						aria-selected={row.path === activePath}
						data-active={row.path === activePath ? "true" : undefined}
						className={cn(
							"flex h-7 w-full items-center gap-1.5 rounded-xs pr-2 text-left text-ui ws-nav-row",
							row.path === activePath && "font-medium",
						)}
						style={indent}
						{...tip(sanitize(row.path))}
						onClick={() => onOpen(row.path, row.entry.kind, "preview")}
						onContextMenu={(event) => {
							event.preventDefault();
							onMenu(row.path, row.entry.kind, folder, menuAtPointer(event));
						}}
						onKeyDown={(event) => handleTreeKeyDown(event, row, index)}
						onDoubleClick={() => row.entry.kind !== "dir" && onOpen(row.path, row.entry.kind, "open")}
						data-tree-entry={row.path}
						data-kind={row.entry.kind}
					>
						<span className="flex w-3 shrink-0 justify-center text-muted" aria-hidden="true">
							{folder && <ChevronRight {...uiIcon(14)} className={cn("motion-safe:transition-transform", row.open && "rotate-90")} />}
						</span>
						<FileTypeIcon path={row.path} isDir={row.entry.kind === "dir"} size={14} />
						<span className={cn("min-w-0 truncate", row.entry.kind === "symlink" && "italic")}>{sanitize(row.entry.name)}</span>
					</Pressable>
				);
			}
		}
	};

	if (mode === "pending") {
		return <div data-virtual-list="" role="none" />;
	}

	if (!virtualized) {
		return (
			<div data-virtual-list="" role="none">
				{rows.map((row, index) => (
					<div key={row.key} role="none">
						{renderRow(row, index)}
					</div>
				))}
			</div>
		);
	}

	return (
		<div className="relative" style={{ height: virtualizer.getTotalSize() }} data-virtual-list="" role="none">
			{virtualItems.map((virtual) => {
				const row = rows[virtual.index];
				if (!row) return null;
				return (
					<div
						key={virtual.key}
						ref={virtualizer.measureElement}
						data-index={virtual.index}
						role="none"
						className="absolute top-0 left-0 w-full"
						style={{ transform: `translateY(${virtual.start}px)` }}
					>
						{renderRow(row, virtual.index)}
					</div>
				);
			})}
		</div>
	);
}

function Centered({ children }: { children: ReactNode }) {
	return <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-ui text-muted">{children}</div>;
}

function EditorLoading() {
	return <Centered>Loading the editor…</Centered>;
}

function TabBody(
	props: EditorTabBodyProps & {
		diffChanges?: number;
		onDiff: (control: DiffControl | null) => void;
		diffControl: MutableRefObject<DiffControl | null>;
	},
) {
	const { tab, store, nodeName, codeOnly, node, machines } = props;
	const asDocument = tab.kind === "file" && showsDocument(tab) && !codeOnly;
	// A local folder only compiles on its own machine.
	const ownMachines = useMemo<DocumentMachines | undefined>(() => {
		if (!machines) return undefined;
		return {
			list: machines.list.filter((machine) => machine.id === node),
			preferredId: node,
			connect: (id) => (id === node ? machines.connect(id) : undefined),
		};
	}, [machines, node]);
	const renderEditor = (target: EditorTab) => (
		<CodeEditor
			scope={props.node}
			tab={target}
			open={props.keys}
			theme={props.theme}
			{...(props.sourceGroupId ? { sourceGroupId: props.sourceGroupId } : {})}
			onChange={(key, text, undo) => {
				store.edit(key, text, undo);
				props.onEdit?.(key);
			}}
			onSave={(key) => void store.save(key)}
			onClearReveal={(key) => store.clearReveal(key)}
			onComposing={(key, on) => store.holdDocument(key, on)}
			{...(props.onSelectionChange ? { onSelectionChange: props.onSelectionChange } : {})}
			{...(props.onAddToChat ? { onAddToChat: props.onAddToChat } : {})}
			{...(props.onAddToNewChat ? { onAddToNewChat: props.onAddToNewChat } : {})}
			{...(props.onFindInFiles ? { onFindInFiles: props.onFindInFiles } : {})}
			diffInline={props.diffInline}
			onDiff={props.onDiff}
		/>
	);
	const editor = renderEditor(tab);

	if (tab.kind === "diff") return <DiffBody {...props} tab={tab} editor={editor} />;
	if (tab.kind === "lsp-target") return <LspTargetBody tab={tab} home={props.home} editor={editor} />;

	const body = tab.body;
	if (body.kind === "loading") return <Centered>Reading {sanitize(tab.name)}…</Centered>;
	if (body.kind === "binary")
		return (
			<Centered>
				{sanitize(tab.name)} is binary ({bytes(body.size)}); the editor opens text files only.
			</Centered>
		);
	if (body.kind === "too_large") {
		return (
			<Centered>
				{sanitize(tab.name)} is over {READ_LIMIT_LABEL}, the most a node sends in one read. Open it in the terminal instead.
			</Centered>
		);
	}
	if (body.kind === "missing")
		return (
			<Centered>
				{sanitize(tab.name)} does not exist on {nodeName}.
			</Centered>
		);
	if (body.kind === "failed") {
		return (
			<div className="p-3">
				<Callout tone="red" title={`Could not read ${sanitize(tab.name)}`}>
					{sanitize(body.message)}
				</Callout>
			</div>
		);
	}
	const branch = props.worktree?.branch ?? tab.document?.branch;
	if (asDocument) {
		return (
			<DocumentBody
				key={tab.key}
				store={store}
				tab={tab}
				nodeName={nodeName}
				connected={!props.offline}
				{...(props.worktree ? { root: props.worktree.path } : {})}
				{...(branch ? { branch: branch.startsWith("HEAD ") ? branch.slice(0, 12) : branch } : {})}
				{...(props.fileAgents ? { agents: props.fileAgents } : {})}
				{...(ownMachines ? { machines: ownMachines } : {})}
				{...(props.codeShell ? { codeShell: true } : {})}
				{...(props.activePane === false ? { activePane: false } : {})}
				{...(props.appSidebarVisible !== undefined ? { appSidebarVisible: props.appSidebarVisible } : {})}
				{...(props.onShowDiff ? { onShowDiff: props.onShowDiff } : {})}
				comparison={editor}
				renderComparison={(target) => (target.key === tab.key ? editor : renderEditor(target))}
				onEdit={() => props.onEdit?.(tab.key)}
			/>
		);
	}
	const relative =
		props.worktree?.path && tab.path.startsWith(`${props.worktree.path}/`)
			? tab.path.slice(props.worktree.path.length + 1)
			: homePath(tab.path, props.home);
	return (
		<>
			{isDocumentPath(tab.path) ? (
				<div className="flex h-11 shrink-0 items-center justify-end gap-2 border-b border-line px-4 max-sm:px-3">
					<span className="hidden min-w-0 flex-1 truncate font-mono text-meta text-subtle [direction:rtl] max-sm:block" data-file-path="">
						<bdi>{sanitize(relative)}</bdi>
					</span>
					{codeOnly ? (
						<span className="min-w-0 truncate text-meta text-muted" data-document-needs-update="">
							Update Pika on {nodeName} to open this file as a document
						</span>
					) : (
						<Button type="button" variant="ghost" size="sm" onClick={() => chooseView(store, tab.key, "document")} data-open-as-document="">
							Open as document
						</Button>
					)}
				</div>
			) : (
				<div className="hidden h-11 shrink-0 items-center border-b border-line px-3 max-sm:flex" data-file-bar="">
					<span className="min-w-0 flex-1 truncate font-mono text-meta text-subtle [direction:rtl]" data-file-path="">
						<bdi>{sanitize(relative)}</bdi>
					</span>
				</div>
			)}
			<FileStatus tab={tab} store={store} nodeName={nodeName} offline={props.offline === true} />
			{editor}
		</>
	);
}

/** Nothing is said, and the text does not move, for a load that is shorter. */
const SLOW_MS = 500;

/**
 * A file as a document. It stays until the code editor is there: "Open as code" changes the view only then, so a
 * failure takes neither the text nor the place in it. After a failure the view does not change by itself, as the owner
 * may be writing again.
 */
function DocumentBody(props: Omit<OpenFileProps, "onOpenCode" | "codeNotice" | "onShown">) {
	const { store, tab } = props;
	const [asked, setAsked] = useState(false);
	const { value, error, loading } = useLate(codeEditor, asked);
	const show = () => chooseView(store, tab.key, "code");
	const here = useRef(false);
	useEffect(() => {
		here.current = true;
		return () => {
			here.current = false;
		};
	}, []);
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		if (!asked) return;
		const timer = setTimeout(() => setSlow(true), SLOW_MS);
		return () => {
			clearTimeout(timer);
			setSlow(false);
		};
	}, [asked]);
	const openCode = () => {
		if (codeEditor.getState().value) return show();
		setAsked(true);
		codeEditor().then(
			() => here.current && show(),
			() => {},
		);
	};
	const notice =
		!asked || (!error && !slow) ? undefined : (
			<div
				role={error ? "alert" : "status"}
				className={cn(
					"flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-2 text-ui text-ink",
					error ? "bg-yellow-soft" : "bg-soft",
				)}
				data-code-notice={error?.reason ?? (value ? "ready" : "loading")}
			>
				<p className="min-w-0 flex-1 basis-[280px]">
					{error
						? `${lateTitle("The code editor", error.reason)}. ${lateDetail(error.reason)}`
						: value
							? "The code editor is loaded now."
							: "Loading the code editor…"}
				</p>
				{error ? (
					<LateAction reason={error.reason} loading={loading} onRetry={openCode} />
				) : (
					value && (
						<Button type="button" size="sm" variant="outline" onClick={show}>
							Open as code
						</Button>
					)
				)}
				<Button type="button" size="sm" variant="ghost" onClick={() => setAsked(false)}>
					Close
				</Button>
			</div>
		);
	return <OpenFile {...props} onOpenCode={openCode} codeNotice={notice} onShown={fetchCodeEditorEarly} />;
}

/** A read-only external/stdlib target tab opened via LSP Go-to-Definition (`RFC-011` §4.3.2 #2). */
function LspTargetBody({ tab, home, editor }: { tab: LspTargetTab; home: string; editor: ReactNode }) {
	return (
		<div className="flex min-h-0 flex-1 flex-col" data-lsp-target-view={tab.key}>
			<LspTargetHeader tab={tab} home={home} />
			{tab.status === "loading" ? (
				<Centered>Reading {sanitize(tab.name)}…</Centered>
			) : tab.status === "too_large" ? (
				<Centered>
					<span data-lsp-target-too-large="">
						{sanitize(tab.name)} exceeds the 16 MiB read-only target inspection limit. Open it directly on the node instead.
					</span>
				</Centered>
			) : tab.status === "failed" ? (
				<div className="p-3">
					<Callout tone="red" title={`Could not read ${sanitize(tab.name)}`}>
						{sanitize(tab.error ?? "Failed to read external target.")}
					</Callout>
				</div>
			) : (
				editor
			)}
		</div>
	);
}

/** A diff tab: what it compares, moving between changes, per-hunk Keep/Revert, inline review notes, and the diff. */
function DiffBody(
	props: EditorTabBodyProps & { tab: DiffTab; editor: ReactNode; diffChanges?: number; diffControl: MutableRefObject<DiffControl | null> },
) {
	const { tab, store, editor, diffChanges, onAddReviewComment, onRefreshChanges } = props;
	const name = sanitize(tab.name);
	const sideLabel = tab.blocked ? lowerLabel(tab.labels[tab.blocked.side === "original" ? 0 : 1]) : "";
	const from = tab.from && homePath(sanitize(tab.from), props.home);
	const empty = tab.status === "ready" && !tab.blocked && tab.original === tab.modified;
	const showsDiff = tab.status !== "failed" && !tab.blocked && !empty && !(tab.status === "loading" && !tab.original && !tab.modified);

	const hunks = useMemo(() => (showsDiff ? computeDiffHunks(tab.original, tab.modified) : []), [showsDiff, tab.original, tab.modified]);
	const [keptHunkIds, setKeptHunkIds] = useState<ReadonlySet<string>>(() => new Set());
	const [revertingId, setRevertingId] = useState<string | null>(null);
	const [revertError, setRevertError] = useState<string | null>(null);
	const [noteOpen, setNoteOpen] = useState(false);

	useEffect(() => {
		setKeptHunkIds(new Set());
		setRevertError(null);
	}, [tab.key, tab.original, tab.modified]);

	const handleKeepHunk = (hunk: DiffHunk) => {
		setKeptHunkIds((current) => {
			const next = new Set(current);
			next.add(hunk.id);
			return next;
		});
	};

	const handleRevertHunk = (hunk: DiffHunk) => {
		if (revertingId !== null || tab.mode === "staged") return;
		setRevertingId(hunk.id);
		setRevertError(null);
		void applyDiffHunkRevert(store, tab, hunk)
			.then((changed) => {
				if (changed) onRefreshChanges?.();
			})
			.catch((error: unknown) => {
				setRevertError(error instanceof Error ? error.message : String(error));
			})
			.finally(() => {
				setRevertingId(null);
			});
	};

	const firstPendingHunk = hunks.find((h) => !keptHunkIds.has(h.id)) ?? hunks[0];
	const defaultStartLine = firstPendingHunk ? Math.max(1, firstPendingHunk.newStart) : 1;
	const defaultEndLine =
		firstPendingHunk && firstPendingHunk.newCount > 1 ? defaultStartLine + firstPendingHunk.newCount - 1 : defaultStartLine;
	const defaultSnippet = firstPendingHunk
		? (firstPendingHunk.newLines.length > 0 ? firstPendingHunk.newLines : firstPendingHunk.oldLines).slice(0, 8).join("\n")
		: undefined;

	const hasReviewRow = showsDiff && (hunks.length > 0 || Boolean(onAddReviewComment));

	return (
		// Focus anywhere in here counts as being in the diff, for its shortcuts.
		<div className="flex min-h-0 flex-1 flex-col" data-diff-view={tab.key} data-diff-node={props.node}>
			<div className="flex shrink-0 flex-col border-b border-line px-3 py-1 text-meta text-muted" data-diff-header={tab.path}>
				<div className="flex min-h-7 items-center gap-2">
					<div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
						<span className="max-w-[180px] shrink-0 truncate font-medium text-ink" {...tip(homePath(sanitize(tab.path), props.home))}>
							{baseName(sanitize(tab.path))}
						</span>
						<span className="min-w-0 truncate text-meta text-subtle" data-diff-labels="">
							{tab.mode === "untracked" ? "Untracked: every line is new" : `${tab.labels[0]} → ${tab.labels[1]}`}
							{from && <span title={sanitize(tab.from)}>, renamed from {from}</span>}
						</span>
						{showsDiff && diffChanges !== undefined && (
							<span className="shrink-0 text-meta text-subtle tabular-nums" data-diff-count={diffChanges}>
								{diffChanges === 1 ? "1 change" : `${diffChanges.toLocaleString("en")} changes`}
							</span>
						)}
					</div>
					<span className="ml-auto flex shrink-0 items-center gap-1">
						{showsDiff && (
							<>
								<Button
									type="button"
									variant="ghost"
									size="xs"
									className="px-1.5"
									{...tip("Previous change", "diff.previous")}
									disabled={!diffChanges}
									onClick={() => props.diffControl.current?.go("previous")}
									data-diff-previous=""
								>
									<Icon name="arrowDown" {...uiIcon(14)} className="rotate-180" />
									<span className="sr-only">Previous change</span>
								</Button>
								<Button
									type="button"
									variant="ghost"
									size="xs"
									className="px-1.5"
									{...tip("Next change", "diff.next")}
									disabled={!diffChanges}
									onClick={() => props.diffControl.current?.go("next")}
									data-diff-next=""
								>
									<Icon name="arrowDown" {...uiIcon(14)} />
									<span className="sr-only">Next change</span>
								</Button>
								<SegmentedControl
									label="Diff layout"
									size="sm"
									value={props.diffInline ? "inline" : "split"}
									options={[
										["split", "Split"],
										["inline", "Inline"],
									]}
									onChange={(value) => props.onDiffInline(value === "inline")}
								/>
							</>
						)}
						<Button
							type="button"
							variant="ghost"
							size="xs"
							className="px-1.5 text-ui"
							onClick={() => void store.refreshDiff(tab.key)}
							data-diff-refresh=""
						>
							Refresh
						</Button>
					</span>
				</div>
				{hasReviewRow && (
					<div className="flex min-h-7 items-center gap-1.5 pt-1" data-diff-review-row="">
						{hunks.length > 0 && (
							<DiffHunkInlineControls
								hunks={hunks}
								keptIds={keptHunkIds}
								canRevert={tab.mode !== "staged"}
								revertingId={revertingId}
								onKeep={handleKeepHunk}
								onRevert={handleRevertHunk}
							/>
						)}
						{onAddReviewComment && (
							<span className="ml-auto shrink-0">
								<ReviewNoteTrigger open={noteOpen} onToggle={() => setNoteOpen((open) => !open)} />
							</span>
						)}
					</div>
				)}
			</div>
			{showsDiff && onAddReviewComment && (
				<InlineReviewNoteComposer
					file={tab.path}
					defaultStartLine={defaultStartLine}
					defaultEndLine={defaultEndLine}
					{...(defaultSnippet ? { defaultSnippet } : {})}
					open={noteOpen}
					onOpenChange={setNoteOpen}
					onAddComment={onAddReviewComment}
				/>
			)}
			{revertError && (
				<div className="shrink-0 border-b border-line bg-red/5 px-3 py-1.5 text-meta text-red" role="alert" data-hunk-revert-error="">
					{sanitize(revertError)}
				</div>
			)}
			{tab.status === "failed" ? (
				<div className="p-3">
					<Callout tone="red" title="Could not load the diff">
						{sanitize(tab.error)}
					</Callout>
				</div>
			) : tab.blocked ? (
				<Centered>
					<span data-diff-blocked={tab.blocked.reason}>
						{tab.blocked.reason === "binary"
							? `${name} is binary in the ${sideLabel}; diffs show text files only.`
							: `${name} is over ${READ_LIMIT_LABEL} in the ${sideLabel}, the most a node sends in one read; diff it in the terminal instead.`}
					</span>
				</Centered>
			) : tab.status === "loading" && !tab.original && !tab.modified ? (
				<Centered>Loading the diff…</Centered>
			) : empty ? (
				<Centered>
					<span data-diff-empty="">
						{tab.mode === "untracked"
							? `${name} is empty.`
							: from
								? `Renamed from ${from}, with the same content.`
								: `No changes between ${lowerLabel(tab.labels[0])} and ${lowerLabel(tab.labels[1])}.`}
					</span>
				</Centered>
			) : (
				editor
			)}
		</div>
	);
}

/** A diff side's label inside a sentence: "the index", but "HEAD". */
const lowerLabel = (label: string): string => (label === "HEAD" ? label : label.toLowerCase());

export type FlatChangeRow =
	| { kind: "header"; key: string; group: ChangeGroup; title: string; count: number }
	| { kind: "item"; key: string; group: ChangeGroup; change: Change; editorKey: string }
	| { kind: "truncated"; key: string; count: number };

const CHANGES_ROW_HEIGHT = 28;
const CHANGES_HEADER_HEIGHT = 28;
const CHANGES_NOTICE_HEIGHT = 36;
const CHANGES_OVERSCAN = 12;

export function flattenChangesList(view: Extract<ChangesSnapshot, { status: "ready" }>): FlatChangeRow[] {
	const rows: FlatChangeRow[] = [];
	for (const [group, title] of CHANGE_GROUPS) {
		const items = view.groups[group];
		if (items.length === 0) continue;
		rows.push({ kind: "header", key: `group:${group}`, group, title, count: items.length });
		for (const change of items) {
			const mode = changeMode(change);
			const editorKey = mode ? `diff:${mode}:${change.path}` : `file:${change.path}`;
			rows.push({ kind: "item", key: `${group}:${change.path}`, group, change, editorKey });
		}
	}
	if (view.truncated) {
		rows.push({ kind: "truncated", key: "truncated", count: view.count });
	}
	return rows;
}

function estimateChangeRow(row: FlatChangeRow | undefined): number {
	if (!row) return CHANGES_ROW_HEIGHT;
	if (row.kind === "header") return CHANGES_HEADER_HEIGHT;
	if (row.kind === "truncated") return CHANGES_NOTICE_HEIGHT;
	return CHANGES_ROW_HEIGHT;
}

function ChangeRowButton({
	change,
	editorKey,
	activeKey,
	onOpen,
}: {
	change: Change;
	editorKey: string;
	activeKey?: string;
	onOpen: (change: Change) => void;
}) {
	const dir = change.relative.includes("/") ? dirName(change.relative) : "";
	return (
		<Pressable
			type="button"
			variant="row"
			className={cn(
				"flex items-center gap-2 py-[3px] pr-2 pl-3 text-ui hover:bg-hover disabled:cursor-default disabled:opacity-60",
				editorKey === activeKey && "bg-hover font-medium",
			)}
			{...tip(
				change.submodule ? `${sanitize(change.relative)} is a submodule; open it as a project of its own` : sanitize(change.relative),
			)}
			disabled={change.submodule}
			aria-current={editorKey === activeKey ? "true" : undefined}
			onClick={() => onOpen(change)}
			data-change={change.path}
			data-change-code={change.code}
		>
			<span className="w-3 shrink-0 text-center font-mono text-meta text-muted" aria-label={codeName(change.code)}>
				{change.code}
			</span>
			<FileTypeIcon path={change.path} size={14} />
			<span className={cn("min-w-0 shrink truncate", change.code === "D" && "line-through")}>{sanitize(baseName(change.relative))}</span>
			{dir && <span className="min-w-0 flex-1 truncate text-meta text-muted">{sanitize(dir)}</span>}
		</Pressable>
	);
}

function VirtualizedChangesBody({
	scrollEl,
	view,
	activeKey,
	onOpen,
}: {
	scrollEl: HTMLDivElement | null;
	view: Extract<ChangesSnapshot, { status: "ready" }>;
	activeKey?: string;
	onOpen: (change: Change) => void;
}) {
	"use no memo";
	const rows = useMemo(() => flattenChangesList(view), [view]);
	const mode = useViewportMode(scrollEl);
	const virtualized = mode === "virtualized";

	const virtualizer = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scrollEl,
		estimateSize: (index) => estimateChangeRow(rows[index]),
		overscan: CHANGES_OVERSCAN,
		getItemKey: (index) => rows[index]?.key ?? index,
		initialOffset: () => scrollEl?.scrollTop ?? 0,
		observeElementOffset: (instance, cb) => {
			const el = instance.scrollElement;
			if (el) {
				const maxOffset = Math.max(0, el.scrollHeight - el.clientHeight);
				const current = Math.min(el.scrollTop, maxOffset);
				if (current > 0) cb(current, false);
			}
			return defaultObserveElementOffset(instance, cb);
		},
		scrollToFn: (offset, options, instance) => {
			const el = instance.scrollElement;
			const target = offset + (options.adjustments ?? 0);
			if (el && Math.abs(el.scrollTop - target) < 0.5) return;
			elementScroll(offset, options, instance);
		},
		measureElement: (element, entry, instance) => {
			const measured = defaultMeasureElement(element, entry, instance);
			if (measured > 0) return measured;
			return estimateChangeRow(rows[instance.indexFromElement(element)]);
		},
		enabled: virtualized,
	});

	if (!virtualized) {
		return (
			<>
				{CHANGE_GROUPS.map(([group, title]) => {
					const items = view.groups[group];
					if (items.length === 0) return null;
					return (
						<section key={group} aria-label={title} data-change-group={group}>
							<h3 className="px-3 pt-2 pb-0.5 text-meta font-semibold text-muted">
								{title} <span className="tabular-nums">{items.length.toLocaleString("en")}</span>
							</h3>
							<ul>
								{items.map((change) => {
									const mode = changeMode(change);
									const key = mode ? `diff:${mode}:${change.path}` : `file:${change.path}`;
									return (
										<li key={`${group}:${change.path}`}>
											<ChangeRowButton change={change} editorKey={key} activeKey={activeKey} onOpen={onOpen} />
										</li>
									);
								})}
							</ul>
						</section>
					);
				})}
				{view.truncated && (
					<p className="px-3 py-2 text-talk text-muted" data-changes-truncated="">
						Showing the first {view.count.toLocaleString("en")} changes; the node lists no more.
					</p>
				)}
			</>
		);
	}

	const virtualItems = virtualizer.getVirtualItems();
	return (
		<div className="relative w-full" style={{ height: virtualizer.getTotalSize() }} data-changes-virtualized="true">
			{virtualItems.map((vItem) => {
				const row = rows[vItem.index]!;
				return (
					<div
						key={vItem.key}
						data-index={vItem.index}
						ref={virtualizer.measureElement}
						className="absolute top-0 left-0 w-full"
						style={{ transform: `translateY(${vItem.start}px)` }}
					>
						{row.kind === "header" ? (
							<h3 className="px-3 pt-2 pb-0.5 text-meta font-semibold text-muted" data-change-group-header={row.group}>
								{row.title} <span className="tabular-nums">{row.count.toLocaleString("en")}</span>
							</h3>
						) : row.kind === "item" ? (
							<div data-change-group-item={row.group}>
								<ChangeRowButton change={row.change} editorKey={row.editorKey} activeKey={activeKey} onOpen={onOpen} />
							</div>
						) : (
							<p className="px-3 py-2 text-talk text-muted" data-changes-truncated="">
								Showing the first {row.count.toLocaleString("en")} changes; the node lists no more.
							</p>
						)}
					</div>
				);
			})}
		</div>
	);
}

/** The work tree's changes in git's groups; each opens its diff (a conflict, its file). */
export function ChangesList({
	view,
	home,
	activeKey,
	onOpen,
	onRefresh,
	scrollEl = null,
}: {
	view: ChangesSnapshot;
	home: string;
	activeKey?: string;
	onOpen: (change: Change) => void;
	onRefresh: () => void;
	scrollEl?: HTMLDivElement | null;
}) {
	if (view.status === "loading") {
		return (
			<p className="px-3 py-2 text-talk text-muted" role="status">
				Loading…
			</p>
		);
	}
	if (view.status === "not_repo")
		return (
			<p className="px-3 py-2 text-talk text-muted" data-changes-state="not_repo">
				This folder is not in a git work tree.
			</p>
		);
	if (view.status === "failed") {
		return (
			<div className="px-3 py-2 text-meta text-red" data-changes-state="failed">
				{sanitize(view.error)}{" "}
				<Pressable type="button" className="underline" onClick={onRefresh}>
					Retry
				</Pressable>
			</div>
		);
	}
	return (
		<>
			<div className="flex items-center gap-1.5 px-3 py-1 text-meta text-muted">
				<Icon name="branch" {...uiIcon(14)} className="shrink-0" />
				<span className="min-w-0 flex-1 truncate" {...tip(sanitize(view.top))} data-changes-branch={view.branch ?? ""}>
					{view.branch ? sanitize(view.branch) : "Detached HEAD"} · {homePath(sanitize(view.top), home)}
				</span>
				<Pressable
					type="button"
					className="shrink-0 underline-offset-2 hover:text-ink hover:underline"
					onClick={onRefresh}
					data-changes-refresh=""
				>
					Refresh
				</Pressable>
			</div>
			{view.count === 0 ? (
				<p className="px-3 py-2 text-talk text-muted" data-changes-state="clean">
					No changes.
				</p>
			) : (
				<VirtualizedChangesBody scrollEl={scrollEl} view={view} activeKey={activeKey} onOpen={onOpen} />
			)}
		</>
	);
}

const CODE_NAMES: Record<string, string> = {
	M: "modified",
	A: "added",
	D: "deleted",
	R: "renamed",
	C: "copied",
	T: "type changed",
	U: "conflict",
	"?": "untracked",
};
const codeName = (code: string): string => CODE_NAMES[code] ?? code;

/** The line above a file's editor: where it lives, saving, and anything that changed on the node. */
function FileStatus({ tab, store, nodeName, offline }: { tab: FileTab; store: EditorStore; nodeName: string; offline: boolean }) {
	const disk = tab.disk;
	const name = sanitize(tab.name);
	if (tab.document) {
		// It saves by itself, about every second while one types: only what goes wrong is worth a line.
		return (
			<>
				<DocumentDiskBar tab={tab} store={store} nodeName={sanitize(nodeName)} connected={!offline} />
				{(tab.saveError || offline) && (
					<div className="flex h-7 shrink-0 items-center border-b border-line px-3 text-meta text-red" role="alert" data-save-error="">
						{offline ? `${sanitize(nodeName)} is offline` : `Not saved: ${sanitize(tab.saveError)}`}
					</div>
				)}
			</>
		);
	}
	return (
		<>
			{disk && (
				<div className="shrink-0 border-b border-ink bg-soft px-3 py-2 text-ui" role="alert" data-disk-change={disk.kind}>
					<p>
						{disk.kind === "deleted"
							? `${name} was deleted on ${nodeName}. Saving writes it again.`
							: disk.kind === "conflict"
								? `${name} changed on ${nodeName} since you opened it, so your save was not written.`
								: `${name} changed on ${nodeName}. Your edits are kept here.`}
					</p>
					{disk.kind !== "deleted" && (
						<div className="mt-2 flex flex-wrap gap-2">
							<Button type="button" variant="secondary" onClick={() => void store.compare(tab.key, !tab.compare)} data-disk-compare="">
								{tab.compare ? "Hide comparison" : "Compare"}
							</Button>
							<Button type="button" variant="secondary" onClick={() => void store.reload(tab.key)} data-disk-reload="">
								Reload theirs
							</Button>
							<Button
								type="button"
								variant="default"
								disabled={tab.saving}
								onClick={() => void store.overwrite(tab.key)}
								data-disk-overwrite=""
							>
								Overwrite with mine
							</Button>
						</div>
					)}
					{tab.compare && disk.kind !== "deleted" && (
						<div className="mt-1 text-meta text-muted">
							{tab.body.kind === "text" && disk.hasLeadingBom !== undefined && disk.hasLeadingBom !== tab.body.hasLeadingBom && (
								<span className="ml-2 text-ink" data-compare-bom-change="">
									({disk.hasLeadingBom ? "UTF-8 BOM added on disk" : "UTF-8 BOM removed on disk"})
								</span>
							)}
						</div>
					)}
				</div>
			)}
			{(tab.saveError || tab.saving || !tab.watched) && (
				<div className="flex h-7 shrink-0 items-center gap-3 border-b border-line px-3 text-meta text-muted">
					{tab.saving && <span role="status">Saving…</span>}
					{tab.saveError && (
						<span className="text-red" role="alert" data-save-error="">
							{sanitize(tab.saveError)}
						</span>
					)}
					{!tab.watched && !tab.saving && (
						<span data-file-unwatched="">Not watched: changes on {nodeName} show when you save or reload.</span>
					)}
				</div>
			)}
		</>
	);
}
