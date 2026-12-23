/**
 * VS Code / Cursor style Workspace Search & Replace panel for Code Mode (`docs/specs/DESIGN_SYSTEM.md`).
 * Powered by `pika-node` `fs.search` (`rg --json` -> shared `FffHost` -> `walk`) and atomic `fs.replace`,
 * with live inline replacement previews, open-tab undo-safe sync, and virtualized grouped results.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import {
	CaseSensitive,
	ChevronDown,
	ChevronRight,
	ChevronsDownUp,
	ChevronsUpDown,
	Eye,
	Filter,
	Loader2,
	MessageSquarePlus,
	RefreshCw,
	Regex,
	Replace,
	ReplaceAll,
	SlidersHorizontal,
	WholeWord,
	X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { FileTypeIcon } from "../../components/FileTypeIcon";
import { UI_ICON_STROKE } from "../../components/icons";
import { cx } from "../../components/ui";
import { tip } from "../chrome/Tooltips";
import { type NodeView, nodeHasCapability } from "../client";
import type { FsSearchFileResult, FsSearchLineMatch, FsSearchResult } from "../contract";
import { type EditorStore, isDirty } from "../editor";
import { baseName, type NodeFiles, normalizePosixPath } from "../files";
import {
	getSearchFocusRequest,
	previewMatchReplacement,
	replaceInOpenText,
	subscribeSearchFocusRequest,
} from "../search-helpers";
import type { CodeContextSelection } from "./surfaceContext";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

const INPUT_BOX =
	"flex h-[28px] min-w-0 flex-1 items-center gap-0.5 rounded-[6px] border border-[var(--ws-line,var(--color-line))] bg-[var(--ws-pill,var(--color-raised))] px-1.5 focus-within:border-accent";
const FILTER_INPUT_BOX =
	"flex h-[26px] min-w-0 items-center gap-0.5 rounded-[6px] border border-[var(--ws-line,var(--color-line))] bg-[var(--ws-pill,var(--color-raised))] px-1.5 focus-within:border-accent";
const TOGGLE_BTN =
	"inline-flex size-5 shrink-0 items-center justify-center rounded-[4px] text-muted transition-colors hover:bg-hover hover:text-ink outline-none focus-visible:outline-2 focus-visible:outline-accent";
const TOGGLE_ACTIVE = "bg-accent-soft text-accent hover:bg-accent-soft hover:text-accent";
const SMALL_ACTION_BTN =
	"inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40 outline-none focus-visible:outline-2 focus-visible:outline-accent";

interface PersistedSearchState {
	query: string;
	replacement: string;
	showReplace: boolean;
	showDetails: boolean;
	caseSensitive: boolean;
	wholeWord: boolean;
	regex: boolean;
	preserveCase: boolean;
	include: string;
	exclude: string;
	useIgnoreFiles: boolean;
	hidden: boolean;
}

const DEFAULT_PERSISTED: PersistedSearchState = {
	query: "",
	replacement: "",
	showReplace: false,
	showDetails: false,
	caseSensitive: false,
	wholeWord: false,
	regex: false,
	preserveCase: false,
	include: "",
	exclude: "",
	useIgnoreFiles: true,
	hidden: false,
};

let lastSearchState: PersistedSearchState = { ...DEFAULT_PERSISTED };

/** Resets persisted search UI state (used in tests). */
export function resetSearchPanelState(): void {
	lastSearchState = { ...DEFAULT_PERSISTED };
}

type FlatSearchRow =
	| { kind: "file"; key: string; file: FsSearchFileResult; collapsed: boolean; visibleCount: number }
	| { kind: "match"; key: string; file: FsSearchFileResult; match: FsSearchLineMatch };

export interface SearchPanelProps {
	nodeView?: NodeView;
	files: NodeFiles | undefined;
	editors?: EditorStore;
	root: string;
	onOpenMatch: (path: string, at: { line: number; column: number }, how: "preview" | "open") => void;
	onAddToChat?: (selection: CodeContextSelection) => void;
	onRefreshChanges?: () => void;
}

function renderHighlightedLine(
	match: FsSearchLineMatch,
	query: string,
	replacement: string,
	showReplace: boolean,
	options: { caseSensitive: boolean; wholeWord: boolean; regex: boolean; preserveCase: boolean },
): ReactNode {
	const text = match.lineText;
	if (!match.submatches || match.submatches.length === 0) {
		return text;
	}
	const parts: ReactNode[] = [];
	let cursor = 0;
	for (let i = 0; i < match.submatches.length; i++) {
		const sm = match.submatches[i]!;
		const start = Math.max(cursor, Math.min(text.length, sm.start));
		const end = Math.max(start, Math.min(text.length, sm.end));
		if (start > cursor) {
			parts.push(text.slice(cursor, start));
		}
		const matchedSlice = text.slice(start, end);
		if (showReplace) {
			const preview = previewMatchReplacement(sm.match || matchedSlice, query, replacement, options);
			parts.push(
				<span key={`${start}-${end}-${i}`} className="inline">
					<del className="rounded-[2px] bg-red-soft px-0.5 text-red line-through">{matchedSlice}</del>
					{preview.length > 0 && (
						<ins className="ml-0.5 rounded-[2px] bg-green/15 px-0.5 text-green no-underline">{preview}</ins>
					)}
				</span>,
			);
		} else {
			parts.push(
				<mark key={`${start}-${end}-${i}`} className="rounded-[2px] bg-yellow-soft px-0.5 font-medium text-ink">
					{matchedSlice}
				</mark>,
			);
		}
		cursor = end;
	}
	if (cursor < text.length) {
		parts.push(text.slice(cursor));
	}
	return parts;
}

function formatEngineLabel(engine: FsSearchResult["engine"]): string {
	if (engine === "rg") return "ripgrep";
	if (engine === "fff") return "fff";
	return "walk";
}

export function SearchPanel({
	nodeView,
	files,
	editors,
	root,
	onOpenMatch,
	onAddToChat,
	onRefreshChanges,
}: SearchPanelProps) {
	const [query, setQuery] = useState(lastSearchState.query);
	const [replacement, setReplacement] = useState(lastSearchState.replacement);
	const [showReplace, setShowReplace] = useState(lastSearchState.showReplace);
	const [showDetails, setShowDetails] = useState(lastSearchState.showDetails);
	const [caseSensitive, setCaseSensitive] = useState(lastSearchState.caseSensitive);
	const [wholeWord, setWholeWord] = useState(lastSearchState.wholeWord);
	const [regex, setRegex] = useState(lastSearchState.regex);
	const [preserveCase, setPreserveCase] = useState(lastSearchState.preserveCase);
	const [include, setInclude] = useState(lastSearchState.include);
	const [exclude, setExclude] = useState(lastSearchState.exclude);
	const [useIgnoreFiles, setUseIgnoreFiles] = useState(lastSearchState.useIgnoreFiles);
	const [hidden, setHidden] = useState(lastSearchState.hidden);

	const [result, setResult] = useState<FsSearchResult | null>(null);
	const [searching, setSearching] = useState(false);
	const [replacing, setReplacing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [confirmReplaceAll, setConfirmReplaceAll] = useState(false);
	const [collapsedFiles, setCollapsedFiles] = useState<ReadonlySet<string>>(() => new Set());
	const [dismissedFiles, setDismissedFiles] = useState<ReadonlySet<string>>(() => new Set());
	const [dismissedLines, setDismissedLines] = useState<ReadonlySet<string>>(() => new Set());
	const [refreshTick, setRefreshTick] = useState(0);

	const searchInputRef = useRef<HTMLInputElement>(null);
	const replaceInputRef = useRef<HTMLInputElement>(null);
	const listParentRef = useRef<HTMLDivElement>(null);
	const reqSeqRef = useRef(0);
	const handledFocusSeqRef = useRef(0);

	const searchCapable = !nodeView || nodeHasCapability(nodeView, "search");

	// Persist UI inputs across sidebar view switches
	useEffect(() => {
		lastSearchState = {
			query,
			replacement,
			showReplace,
			showDetails,
			caseSensitive,
			wholeWord,
			regex,
			preserveCase,
			include,
			exclude,
			useIgnoreFiles,
			hidden,
		};
	}, [query, replacement, showReplace, showDetails, caseSensitive, wholeWord, regex, preserveCase, include, exclude, useIgnoreFiles, hidden]);

	// Honor `⌘⇧F` / `⌘⇧H` focus signals
	const focusReq = useSyncExternalStore(subscribeSearchFocusRequest, getSearchFocusRequest);
	useEffect(() => {
		if (!focusReq || focusReq.seq === handledFocusSeqRef.current) return;
		handledFocusSeqRef.current = focusReq.seq;
		if (focusReq.replace) setShowReplace(true);
		if (focusReq.query) setQuery(focusReq.query);
		requestAnimationFrame(() => {
			const input = focusReq.replace && (focusReq.query || query) ? replaceInputRef.current : searchInputRef.current;
			input?.focus();
			input?.select();
		});
	}, [focusReq, query]);

	// Auto-focus search input on mount when query is empty
	useEffect(() => {
		if (!focusReq) {
			searchInputRef.current?.focus();
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// Debounced live search
	useEffect(() => {
		if (!files || !root || !searchCapable) {
			setSearching(false);
			return;
		}
		if (!query) {
			reqSeqRef.current++;
			setResult(null);
			setSearching(false);
			setError(null);
			setConfirmReplaceAll(false);
			return;
		}
		const seq = ++reqSeqRef.current;
		setSearching(true);
		setError(null);
		setConfirmReplaceAll(false);

		const timer = setTimeout(() => {
			void files
				.search({
					root,
					query,
					caseSensitive,
					wholeWord,
					regex,
					...(include.trim() ? { include: include.trim() } : {}),
					...(exclude.trim() ? { exclude: exclude.trim() } : {}),
					useIgnoreFiles,
					hidden,
				})
				.then((res) => {
					if (reqSeqRef.current !== seq) return;
					setResult(res);
					setDismissedFiles(new Set());
					setDismissedLines(new Set());
					setCollapsedFiles(new Set());
					setSearching(false);
				})
				.catch((err: unknown) => {
					if (reqSeqRef.current !== seq) return;
					setSearching(false);
					setError(err instanceof Error ? err.message : String(err));
				});
		}, 160);

		return () => clearTimeout(timer);
	}, [files, root, searchCapable, query, caseSensitive, wholeWord, regex, include, exclude, useIgnoreFiles, hidden, refreshTick]);

	const visibleFiles = useMemo(() => {
		if (!result) return [];
		const out: Array<{ file: FsSearchFileResult; matches: FsSearchLineMatch[]; count: number }> = [];
		for (const file of result.files) {
			if (dismissedFiles.has(file.path)) continue;
			const matches = file.matches.filter((m) => !dismissedLines.has(`${file.path}\0${m.line}`));
			if (matches.length === 0) continue;
			const count = matches.reduce((sum, m) => sum + Math.max(1, m.submatches.length), 0);
			out.push({ file, matches, count });
		}
		return out;
	}, [result, dismissedFiles, dismissedLines]);

	const totalVisibleMatches = useMemo(() => visibleFiles.reduce((sum, f) => sum + f.count, 0), [visibleFiles]);

	const flatRows = useMemo<FlatSearchRow[]>(() => {
		const rows: FlatSearchRow[] = [];
		for (const entry of visibleFiles) {
			const collapsed = collapsedFiles.has(entry.file.path);
			rows.push({
				kind: "file",
				key: `f:${entry.file.path}`,
				file: entry.file,
				collapsed,
				visibleCount: entry.count,
			});
			if (!collapsed) {
				for (const match of entry.matches) {
					rows.push({
						kind: "match",
						key: `m:${entry.file.path}:${match.line}`,
						file: entry.file,
						match,
					});
				}
			}
		}
		return rows;
	}, [visibleFiles, collapsedFiles]);

	const virtualizer = useVirtualizer({
		count: flatRows.length,
		getScrollElement: () => listParentRef.current,
		estimateSize: (index) => (flatRows[index]?.kind === "file" ? 26 : 24),
		overscan: 16,
		initialRect: { width: 260, height: 480 },
		observeElementRect: (instance, cb) => {
			const el = instance.scrollElement;
			if (!el) return;
			const notify = () => {
				const h = el.clientHeight;
				const w = el.clientWidth;
				cb(h > 0 ? { width: w || 260, height: h } : { width: 260, height: 480 });
			};
			notify();
			if (typeof ResizeObserver === "undefined") return;
			const ro = new ResizeObserver(notify);
			ro.observe(el);
			return () => ro.disconnect();
		},
	});

	const allCollapsed = visibleFiles.length > 0 && visibleFiles.every((f) => collapsedFiles.has(f.file.path));
	const toggleCollapseAll = useCallback(() => {
		if (allCollapsed) {
			setCollapsedFiles(new Set());
		} else {
			setCollapsedFiles(new Set(visibleFiles.map((f) => f.file.path)));
		}
	}, [allCollapsed, visibleFiles]);

	const toggleFile = useCallback((path: string) => {
		setCollapsedFiles((prev) => {
			const next = new Set(prev);
			if (next.has(path)) next.delete(path);
			else next.add(path);
			return next;
		});
	}, []);

	const dismissFile = useCallback((path: string) => {
		setDismissedFiles((prev) => new Set(prev).add(path));
	}, []);

	const dismissLine = useCallback((path: string, line: number) => {
		setDismissedLines((prev) => new Set(prev).add(`${path}\0${line}`));
	}, []);

	/**
	 * Executes Replace cleanly across BOTH open `EditorStore` tabs (preserving Monaco undo stack,
	 * auto-saving previously-clean tabs while keeping dirty tabs dirty) AND closed files on disk
	 * via atomic `fs.replace`.
	 */
	const runReplace = useCallback(
		async (scope: { kind: "all" } | { kind: "file"; path: string } | { kind: "match"; path: string; match: FsSearchLineMatch }) => {
			if (!files || !root || !query || replacing) return;
			setReplacing(true);
			setError(null);
			setNotice(null);
			setConfirmReplaceAll(false);

			try {
				const openTabs = editors ? Object.values(editors.getSnapshot().tabs) : [];
				const loadedTabByNormPath = new Map<string, (typeof openTabs)[number]>();
				for (const t of openTabs) {
					if (t.kind === "file" && t.body.kind === "text") {
						loadedTabByNormPath.set(normalizePosixPath(t.path), t);
					}
				}

				const matchOpts = { caseSensitive, wholeWord, regex, preserveCase };
				let openReplacements = 0;
				let openFilesChanged = 0;
				const openPathsHandled: string[] = [];

				const applyToOpenTab = async (
					filePath: string,
					target?: { line: number; column: number; length: number },
				): Promise<boolean> => {
					const norm = normalizePosixPath(filePath);
					const tab = loadedTabByNormPath.get(norm);
					if (!tab || tab.kind !== "file" || tab.body.kind !== "text" || !editors) return false;
					const wasDirty = isDirty(tab);
					const res = replaceInOpenText(tab.body.text, query, replacement, {
						...matchOpts,
						...(target ? { target } : {}),
					});
					openPathsHandled.push(filePath);
					if (res.replacements > 0) {
						editors.replaceRawText(tab.key, res.text);
						if (!wasDirty) {
							await editors.save(tab.key);
						}
						openReplacements += res.replacements;
						openFilesChanged += 1;
					}
					return true;
				};

				let diskReplacements = 0;
				let diskFilesChanged = 0;

				if (scope.kind === "match") {
					const firstSub = scope.match.submatches[0];
					const target = {
						path: scope.path,
						line: scope.match.line,
						column: scope.match.column,
						length: firstSub ? firstSub.end - firstSub.start : query.length,
					};
					const handledInEditor = await applyToOpenTab(scope.path, target);
					if (!handledInEditor) {
						const res = await files.replace({
							root,
							query,
							replacement,
							...matchOpts,
							target,
						});
						diskReplacements = res.totalReplacements;
						diskFilesChanged = res.totalFiles;
					}
				} else if (scope.kind === "file") {
					const handledInEditor = await applyToOpenTab(scope.path);
					if (!handledInEditor) {
						const res = await files.replace({
							root,
							query,
							replacement,
							...matchOpts,
							paths: [scope.path],
						});
						diskReplacements = res.totalReplacements;
						diskFilesChanged = res.totalFiles;
					}
				} else {
					const targetPaths = visibleFiles.map((f) => f.file.path);
					for (const filePath of targetPaths) {
						await applyToOpenTab(filePath);
					}
					const remainingDiskPaths = targetPaths.filter((p) => !openPathsHandled.includes(p));
					if (remainingDiskPaths.length > 0) {
						const res = await files.replace({
							root,
							query,
							replacement,
							...matchOpts,
							...(include.trim() ? { include: include.trim() } : {}),
							...(exclude.trim() ? { exclude: exclude.trim() } : {}),
							useIgnoreFiles,
							hidden,
							paths: remainingDiskPaths,
							excludePaths: openPathsHandled,
						});
						diskReplacements = res.totalReplacements;
						diskFilesChanged = res.totalFiles;
					}
				}

				const totalRep = openReplacements + diskReplacements;
				const totalFil = openFilesChanged + diskFilesChanged;
				if (totalRep > 0) {
					setNotice(`Replaced ${totalRep} ${totalRep === 1 ? "occurrence" : "occurrences"} in ${totalFil} ${totalFil === 1 ? "file" : "files"}`);
					onRefreshChanges?.();
				}
				setRefreshTick((n) => n + 1);
			} catch (err: unknown) {
				setError(err instanceof Error ? err.message : String(err));
			} finally {
				setReplacing(false);
			}
		},
		[
			files,
			root,
			query,
			replacement,
			replacing,
			editors,
			caseSensitive,
			wholeWord,
			regex,
			preserveCase,
			visibleFiles,
			include,
			exclude,
			useIgnoreFiles,
			hidden,
			onRefreshChanges,
		],
	);

	const handleReplaceAllClick = () => {
		if (totalVisibleMatches === 0 || replacing) return;
		if (visibleFiles.length > 1 || totalVisibleMatches > 10) {
			setConfirmReplaceAll(true);
		} else {
			void runReplace({ kind: "all" });
		}
	};

	const hasActiveFilters = Boolean(include.trim() || exclude.trim() || !useIgnoreFiles || hidden);

	if (!searchCapable) {
		return (
			<div className="flex flex-1 flex-col items-start gap-1.5 px-3 py-4 text-[12px] text-muted" data-search-panel="" data-search-unsupported="">
				<p className="font-medium text-ink">Search unavailable</p>
				<p className="text-[11px] text-subtle">Upgrade pika-node on this machine to enable workspace search and replace.</p>
			</div>
		);
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-search-panel="">
			{/* Search & Replace input cluster */}
			<div className="flex shrink-0 flex-col gap-1.5 border-b border-[var(--ws-line,var(--color-line))] px-2 py-2">
				<div className="flex items-start gap-1">
					<button
						type="button"
						onClick={() => setShowReplace((prev) => !prev)}
						aria-expanded={showReplace}
						aria-label={showReplace ? "Hide replace" : "Show replace"}
						{...tip(showReplace ? "Hide replace" : "Toggle replace", "search.replace")}
						data-search-toggle-replace=""
						className="mt-0.5 flex h-[24px] w-[18px] shrink-0 items-center justify-center rounded-[4px] text-muted transition-colors hover:bg-hover hover:text-ink outline-none focus-visible:outline-2 focus-visible:outline-accent"
					>
						{showReplace ? <ChevronDown size={13} {...ICON} /> : <ChevronRight size={13} {...ICON} />}
					</button>

					<div className="flex min-w-0 flex-1 flex-col gap-1.5">
						<div className={INPUT_BOX}>
							<input
								ref={searchInputRef}
								type="text"
								value={query}
								onChange={(e) => {
									setNotice(null);
									setQuery(e.target.value);
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										setRefreshTick((n) => n + 1);
									} else if (e.key === "Escape" && query) {
										e.preventDefault();
										setQuery("");
									}
								}}
								placeholder="Search"
								aria-label="Search in files"
								spellCheck={false}
								data-search-input=""
								className="min-w-0 flex-1 bg-transparent text-[12px] text-ink placeholder:text-subtle outline-none"
							/>
							<button
								type="button"
								aria-pressed={caseSensitive}
								aria-label="Match Case"
								{...tip("Match Case")}
								data-search-opt="case"
								onClick={() => setCaseSensitive((v) => !v)}
								className={cx(TOGGLE_BTN, caseSensitive && TOGGLE_ACTIVE)}
							>
								<CaseSensitive size={13} {...ICON} />
							</button>
							<button
								type="button"
								aria-pressed={wholeWord}
								aria-label="Match Whole Word"
								{...tip("Match Whole Word")}
								data-search-opt="word"
								onClick={() => setWholeWord((v) => !v)}
								className={cx(TOGGLE_BTN, wholeWord && TOGGLE_ACTIVE)}
							>
								<WholeWord size={13} {...ICON} />
							</button>
							<button
								type="button"
								aria-pressed={regex}
								aria-label="Use Regular Expression"
								{...tip("Use Regular Expression")}
								data-search-opt="regex"
								onClick={() => setRegex((v) => !v)}
								className={cx(TOGGLE_BTN, regex && TOGGLE_ACTIVE)}
							>
								<Regex size={13} {...ICON} />
							</button>
						</div>

						{showReplace && (
							<div className="flex items-center gap-1">
								<div className={INPUT_BOX}>
									<input
										ref={replaceInputRef}
										type="text"
										value={replacement}
										onChange={(e) => setReplacement(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
												e.preventDefault();
												handleReplaceAllClick();
											}
										}}
										placeholder="Replace"
										aria-label="Replace with"
										spellCheck={false}
										data-replace-input=""
										className="min-w-0 flex-1 bg-transparent text-[12px] text-ink placeholder:text-subtle outline-none"
									/>
									<button
										type="button"
										aria-pressed={preserveCase}
										aria-label="Preserve Case"
										{...tip("Preserve Case")}
										data-replace-preserve-case=""
										onClick={() => setPreserveCase((v) => !v)}
										className={cx(TOGGLE_BTN, "text-[11px] font-semibold", preserveCase && TOGGLE_ACTIVE)}
									>
										AB
									</button>
								</div>
								<button
									type="button"
									disabled={totalVisibleMatches === 0 || replacing || !query}
									onClick={handleReplaceAllClick}
									aria-label="Replace All"
									{...tip("Replace All")}
									data-replace-all=""
									className="inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-35 outline-none focus-visible:outline-2 focus-visible:outline-accent"
								>
									{replacing ? <Loader2 size={13} {...ICON} className="animate-spin" /> : <ReplaceAll size={14} {...ICON} />}
								</button>
							</div>
						)}
					</div>
				</div>

				{/* Collapsible files-to-include / files-to-exclude */}
				{showDetails && (
					<div className="flex flex-col gap-1.5 pl-[22px]">
						<div className="flex flex-col gap-0.5">
							<label htmlFor="pika-search-include" className="text-[11px] text-subtle">
								files to include
							</label>
							<div className={FILTER_INPUT_BOX}>
								<input
									id="pika-search-include"
									type="text"
									value={include}
									onChange={(e) => setInclude(e.target.value)}
									placeholder="e.g. src/**, *.ts"
									spellCheck={false}
									data-search-include=""
									className="min-w-0 flex-1 bg-transparent text-[12px] text-ink placeholder:text-subtle outline-none"
								/>
							</div>
						</div>
						<div className="flex flex-col gap-0.5">
							<label htmlFor="pika-search-exclude" className="text-[11px] text-subtle">
								files to exclude
							</label>
							<div className={FILTER_INPUT_BOX}>
								<input
									id="pika-search-exclude"
									type="text"
									value={exclude}
									onChange={(e) => setExclude(e.target.value)}
									placeholder="e.g. dist/**, *.test.ts"
									spellCheck={false}
									data-search-exclude=""
									className="min-w-0 flex-1 bg-transparent text-[12px] text-ink placeholder:text-subtle outline-none"
								/>
								<button
									type="button"
									aria-pressed={useIgnoreFiles}
									aria-label="Use Exclude Settings and Ignore Files"
									{...tip(useIgnoreFiles ? "Respecting .gitignore" : "Searching gitignored files")}
									data-search-opt="ignore"
									onClick={() => setUseIgnoreFiles((v) => !v)}
									className={cx(TOGGLE_BTN, useIgnoreFiles && TOGGLE_ACTIVE)}
								>
									<Filter size={12} {...ICON} />
								</button>
								<button
									type="button"
									aria-pressed={hidden}
									aria-label="Include Hidden Files"
									{...tip(hidden ? "Including dotfiles" : "Hiding dotfiles")}
									data-search-opt="hidden"
									onClick={() => setHidden((v) => !v)}
									className={cx(TOGGLE_BTN, hidden && TOGGLE_ACTIVE)}
								>
									<Eye size={12} {...ICON} />
								</button>
							</div>
						</div>
					</div>
				)}

				{/* Summary + toolbar actions */}
				<div className="flex items-center justify-between gap-1 pl-[22px]">
					<span
						className="min-w-0 truncate text-[11px] text-subtle tnum"
						data-search-summary=""
						{...(result ? tip(`Engine: ${formatEngineLabel(result.engine)} (${result.durationMs}ms)`) : {})}
					>
						{searching ? (
							<span className="inline-flex items-center gap-1">
								<Loader2 size={11} {...ICON} className="animate-spin" />
								Searching…
							</span>
						) : !query ? (
							"Search workspace"
						) : visibleFiles.length === 0 ? (
							"No results"
						) : (
							`${totalVisibleMatches.toLocaleString("en")}${result?.truncated ? "+" : ""} ${totalVisibleMatches === 1 ? "result" : "results"} in ${visibleFiles.length.toLocaleString("en")} ${visibleFiles.length === 1 ? "file" : "files"}`
						)}
					</span>

					<div className="flex shrink-0 items-center gap-0.5">
						<button
							type="button"
							disabled={!query || searching}
							onClick={() => setRefreshTick((n) => n + 1)}
							aria-label="Refresh search"
							{...tip("Refresh search")}
							className={SMALL_ACTION_BTN}
						>
							<RefreshCw size={12} {...ICON} />
						</button>
						<button
							type="button"
							disabled={visibleFiles.length === 0}
							onClick={toggleCollapseAll}
							aria-label={allCollapsed ? "Expand all results" : "Collapse all results"}
							{...tip(allCollapsed ? "Expand all" : "Collapse all")}
							className={SMALL_ACTION_BTN}
						>
							{allCollapsed ? <ChevronsUpDown size={12} {...ICON} /> : <ChevronsDownUp size={12} {...ICON} />}
						</button>
						<button
							type="button"
							aria-expanded={showDetails}
							aria-label="Toggle search filters"
							{...tip("Files to include / exclude")}
							data-search-toggle-details=""
							onClick={() => setShowDetails((v) => !v)}
							className={cx(SMALL_ACTION_BTN, (showDetails || hasActiveFilters) && TOGGLE_ACTIVE)}
						>
							<SlidersHorizontal size={12} {...ICON} />
						</button>
					</div>
				</div>

				{/* Bulk Replace confirmation bar */}
				{confirmReplaceAll && (
					<div
						className="ml-[22px] flex items-center justify-between gap-2 rounded-[6px] border border-[var(--ws-line,var(--color-line))] bg-[var(--ws-subtle,var(--color-soft))] px-2 py-1.5 text-[11px]"
						data-replace-confirm=""
					>
						<span className="min-w-0 truncate text-ink tnum">
							Replace {totalVisibleMatches} in {visibleFiles.length} files?
						</span>
						<div className="flex shrink-0 items-center gap-1">
							<button
								type="button"
								onClick={() => setConfirmReplaceAll(false)}
								className="h-[22px] rounded-[4px] px-1.5 text-[11px] text-muted hover:bg-hover hover:text-ink"
							>
								Cancel
							</button>
							<button
								type="button"
								onClick={() => void runReplace({ kind: "all" })}
								data-replace-confirm-apply=""
								className="h-[22px] rounded-[4px] bg-accent px-2 text-[11px] font-medium text-white hover:opacity-90"
							>
								Replace
							</button>
						</div>
					</div>
				)}

				{error && (
					<p className="ml-[22px] rounded-[4px] bg-red-soft px-2 py-1 text-[11px] text-red" role="alert" data-search-error="">
						{error}
					</p>
				)}

				{notice && !error && (
					<div className="ml-[22px] flex items-center justify-between gap-1 rounded-[4px] bg-accent-soft px-2 py-1 text-[11px] text-accent" data-search-notice="">
						<span className="truncate">{notice}</span>
						<button
							type="button"
							aria-label="Dismiss notice"
							onClick={() => setNotice(null)}
							className="shrink-0 opacity-75 hover:opacity-100"
						>
							<X size={11} {...ICON} />
						</button>
					</div>
				)}
			</div>

			{/* Virtualized results tree */}
			<div ref={listParentRef} className="min-h-0 flex-1 overflow-y-auto px-1 py-1" data-search-results="">
				{!files ? (
					<p className="px-2 py-3 text-[12px] text-subtle">Connect a node to search files.</p>
				) : flatRows.length === 0 ? (
					query && !searching && !error ? (
						<p className="px-2 py-3 text-[12px] text-subtle">No matching lines found.</p>
					) : null
				) : (
					<div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
						{virtualizer.getVirtualItems().map((item) => {
							const row = flatRows[item.index]!;
							if (row.kind === "file") {
								const name = baseName(row.file.relativePath);
								const slashIdx = row.file.relativePath.lastIndexOf("/");
								const dirLabel = slashIdx > 0 ? row.file.relativePath.slice(0, slashIdx) : "";
								return (
									<div
										key={row.key}
										data-search-file={row.file.relativePath}
										style={{
											position: "absolute",
											top: 0,
											left: 0,
											width: "100%",
											height: `${item.size}px`,
											transform: `translateY(${item.start}px)`,
										}}
										className="group flex items-center gap-1 rounded-[4px] px-1 hover:bg-hover"
									>
										<button
											type="button"
											onClick={() => toggleFile(row.file.path)}
											aria-expanded={!row.collapsed}
											className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
										>
											{row.collapsed ? (
												<ChevronRight size={12} {...ICON} className="shrink-0 text-subtle" />
											) : (
												<ChevronDown size={12} {...ICON} className="shrink-0 text-subtle" />
											)}
											<FileTypeIcon path={row.file.relativePath} className="size-3.5 shrink-0" />
											<span className="truncate text-[12px] font-medium text-ink">{name}</span>
											{dirLabel && <span className="truncate text-[11px] text-subtle">{dirLabel}</span>}
										</button>

										<div className="flex shrink-0 items-center gap-0.5">
											{onAddToChat && (
												<button
													type="button"
													onClick={(e) => {
														e.stopPropagation();
														onAddToChat({ path: row.file.path });
													}}
													aria-label={`Add ${name} to chat`}
													{...tip("Add to Chat")}
													data-search-add-file={row.file.relativePath}
													className="hidden size-5 items-center justify-center rounded-[4px] text-muted hover:bg-hover hover:text-ink group-hover:inline-flex"
												>
													<MessageSquarePlus size={12} {...ICON} />
												</button>
											)}
											{showReplace && (
												<button
													type="button"
													disabled={replacing}
													onClick={(e) => {
														e.stopPropagation();
														void runReplace({ kind: "file", path: row.file.path });
													}}
													aria-label={`Replace all in ${name}`}
													{...tip("Replace all in file")}
													data-search-replace-file={row.file.relativePath}
													className="hidden size-5 items-center justify-center rounded-[4px] text-muted hover:bg-hover hover:text-ink group-hover:inline-flex"
												>
													<ReplaceAll size={12} {...ICON} />
												</button>
											)}
											<button
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													dismissFile(row.file.path);
												}}
												aria-label={`Dismiss ${name}`}
												{...tip("Dismiss")}
												className="hidden size-5 items-center justify-center rounded-[4px] text-muted hover:bg-hover hover:text-ink group-hover:inline-flex"
											>
												<X size={11} {...ICON} />
											</button>
											<span className="rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 text-[11px] text-muted tnum">
												{row.visibleCount}
											</span>
										</div>
									</div>
								);
							}

							return (
								<div
									key={row.key}
									data-search-match={`${row.file.relativePath}:${row.match.line}`}
									style={{
										position: "absolute",
										top: 0,
										left: 0,
										width: "100%",
										height: `${item.size}px`,
										transform: `translateY(${item.start}px)`,
									}}
									className="group flex items-center gap-1 rounded-[4px] pl-5 pr-1 hover:bg-hover"
								>
									<button
										type="button"
										onClick={() => onOpenMatch(row.file.path, { line: row.match.line, column: row.match.column }, "preview")}
										onDoubleClick={() => onOpenMatch(row.file.path, { line: row.match.line, column: row.match.column }, "open")}
										className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
									>
										<span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted">
											{renderHighlightedLine(row.match, query, replacement, showReplace, {
												caseSensitive,
												wholeWord,
												regex,
												preserveCase,
											})}
										</span>
										<span className="shrink-0 font-mono text-[11px] text-subtle tnum group-hover:hidden">
											{row.match.line}
										</span>
									</button>
									<div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
										{onAddToChat && (
											<button
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													onAddToChat({
														path: row.file.path,
														startLine: row.match.line,
														endLine: row.match.line,
														snippet: row.match.lineText.trim(),
													});
												}}
												aria-label={`Add line ${row.match.line} to chat`}
												{...tip("Add to Chat")}
												data-search-add-match={`${row.file.relativePath}:${row.match.line}`}
												className="inline-flex size-5 items-center justify-center rounded-[4px] text-muted hover:bg-hover hover:text-ink"
											>
												<MessageSquarePlus size={11} {...ICON} />
											</button>
										)}
										{showReplace && (
											<button
												type="button"
												disabled={replacing}
												onClick={(e) => {
													e.stopPropagation();
													void runReplace({ kind: "match", path: row.file.path, match: row.match });
												}}
												aria-label={`Replace on line ${row.match.line}`}
												{...tip("Replace")}
												data-search-replace-match={`${row.file.relativePath}:${row.match.line}`}
												className="inline-flex size-5 items-center justify-center rounded-[4px] text-muted hover:bg-hover hover:text-ink"
											>
												<Replace size={11} {...ICON} />
											</button>
										)}
										<button
											type="button"
											onClick={(e) => {
												e.stopPropagation();
												dismissLine(row.file.path, row.match.line);
											}}
											aria-label={`Dismiss line ${row.match.line}`}
											{...tip("Dismiss")}
											className="inline-flex size-5 items-center justify-center rounded-[4px] text-muted hover:bg-hover hover:text-ink"
										>
											<X size={11} {...ICON} />
										</button>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}
