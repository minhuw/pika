import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { Icons } from "../../components/icons";
import { Button } from "../../components/ui-shadcn/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "../../components/ui-shadcn/dialog";
import { Input } from "../../components/ui-shadcn/input";
import { cn } from "../../components/ui-shadcn/utils";
import { homePath } from "../client";
import { dirName, expandHome, joinPath } from "../files";

export interface FolderQuickRoot {
	label: string;
	path: string;
	kind?: "home" | "git" | "folder";
}

export interface FolderPickerDialogProps {
	open: boolean;
	nodeName: string;
	home: string;
	initialPath: string;
	title?: string;
	confirmLabel?: string;
	/** Optional non-blocking notice banner shown inside the dialog (e.g. native picker fallback reason). */
	notice?: string;
	listFolders: (dir: string) => Promise<string[]>;
	quickRoots?: readonly FolderQuickRoot[];
	onSelect: (path: string) => void;
	onCancel: () => void;
}

interface BreadcrumbSegment {
	label: string;
	path: string;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function isMissingDirError(error: unknown): boolean {
	if (error && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		if (code === "not_found" || code === "not_a_directory") return true;
	}
	return /ENOENT|ENOTDIR|not found|no such|not a directory/i.test(errorText(error));
}

/** Collapse repeated slashes and remove trailing slashes (preserving root `/`). */
export function normalizeFolderPath(path: string): string {
	const collapsed = path.trim().replace(/\/+/g, "/");
	if (!collapsed) return "";
	return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

/** Resolve an initial/user path (supporting `~`) into a normalized absolute directory path. */
export function resolveAbsFolderPath(path: string, home: string): string {
	const normalizedHome = normalizeFolderPath(home) || "/";
	const trimmed = path.trim();
	if (!trimmed) return normalizedHome;
	const expanded = expandHome(trimmed, normalizedHome);
	if (!expanded) return normalizedHome;
	return normalizeFolderPath(expanded) || "/";
}

/** Build clickable breadcrumb segments, collapsing the home prefix to `~` when inside `home`. */
function buildBreadcrumbs(absPath: string, normalizedHome: string): BreadcrumbSegment[] {
	const clean = normalizeFolderPath(absPath) || "/";
	if (normalizedHome && normalizedHome !== "/" && (clean === normalizedHome || clean.startsWith(`${normalizedHome}/`))) {
		const rest = clean.slice(normalizedHome.length).replace(/^\/+/, "");
		const segments: BreadcrumbSegment[] = [{ label: "~", path: normalizedHome }];
		if (!rest) return segments;
		let acc = normalizedHome;
		for (const part of rest.split("/")) {
			acc = joinPath(acc, part);
			segments.push({ label: part, path: acc });
		}
		return segments;
	}
	if (clean === "/") return [{ label: "/", path: "/" }];
	const segments: BreadcrumbSegment[] = [{ label: "/", path: "/" }];
	let acc = "/";
	for (const part of clean.slice(1).split("/")) {
		acc = joinPath(acc, part);
		segments.push({ label: part, path: acc });
	}
	return segments;
}

function compareFolderNames(a: string, b: string): number {
	return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

function HomeIcon({ size = 13, className }: { size?: number; className?: string }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={className}
		>
			<path d="M2.5 7.5 8 3l5.5 4.5" />
			<path d="M4 6.5v6.5h8V6.5" />
		</svg>
	);
}

function ArrowUpIcon({ size = 13, className }: { size?: number; className?: string }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={className}
		>
			<path d="M8 12.5v-9M4.5 7 8 3.5 11.5 7" />
		</svg>
	);
}

function ChevronRightIcon({ size = 12, className }: { size?: number; className?: string }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={className}
		>
			<path d="M6 3.5 10.5 8 6 12.5" />
		</svg>
	);
}

/**
 * In-app Graphite Flat Compact directory browser backed by a node's `fs.readDir` (`listFolders`).
 * Used on Web browsers, remote nodes, and as a resilient fallback when native OS pickers are unavailable.
 */
export function FolderPickerDialog(props: FolderPickerDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={(next) => !next && props.onCancel()}>
			{props.open && <FolderPickerDialogBody {...props} />}
		</Dialog>
	);
}

function FolderPickerDialogBody({
	nodeName,
	home,
	initialPath,
	title,
	confirmLabel,
	notice,
	listFolders,
	quickRoots,
	onSelect,
}: Omit<FolderPickerDialogProps, "open" | "onCancel">) {
	const normalizedHome = useMemo(() => normalizeFolderPath(home) || "/", [home]);
	const [currentDir, setCurrentDir] = useState(() => resolveAbsFolderPath(initialPath, normalizedHome));
	const [folders, setFolders] = useState<string[]>([]);
	const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
	const [errorMessage, setErrorMessage] = useState<string>();
	const [filter, setFilter] = useState("");
	const [showHidden, setShowHidden] = useState(false);
	const [highlightedName, setHighlightedName] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);
	const [reloadNonce, setReloadNonce] = useState(0);

	const baseId = useId();
	const filterRef = useRef<HTMLInputElement>(null);
	const listboxRef = useRef<HTMLDivElement>(null);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const allowInitialFallbackRef = useRef(true);
	const skipFetchForDirRef = useRef<string | null>(null);

	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
		};
	}, []);

	useEffect(() => {
		if (skipFetchForDirRef.current === currentDir) {
			skipFetchForDirRef.current = null;
			return;
		}
		let cancelled = false;
		const attempt = reloadNonce;
		const canFallback = allowInitialFallbackRef.current;
		setStatus("loading");
		setErrorMessage(undefined);

		const load = async () => {
			let target = currentDir;
			const visited = new Set<string>();
			while (true) {
				visited.add(target);
				try {
					const names = await listFolders(target);
					if (cancelled || attempt < 0) return;
					allowInitialFallbackRef.current = false;
					const unique = Array.from(new Set(names.filter((name) => Boolean(name)))).sort(compareFolderNames);
					if (target !== currentDir) {
						skipFetchForDirRef.current = target;
						setCurrentDir(target);
					}
					setFolders(unique);
					setStatus("ready");
					return;
				} catch (error: unknown) {
					if (cancelled || attempt < 0) return;
					if (!canFallback || !isMissingDirError(error)) {
						allowInitialFallbackRef.current = false;
						if (target !== currentDir) {
							skipFetchForDirRef.current = target;
							setCurrentDir(target);
						}
						setFolders([]);
						setErrorMessage(errorText(error));
						setStatus("error");
						return;
					}
					const parent = target !== "/" ? dirName(target) : undefined;
					let nextCandidate: string | undefined;
					if (parent && parent !== "/" && !visited.has(parent)) {
						nextCandidate = parent;
					} else if (normalizedHome && normalizedHome !== "/" && !visited.has(normalizedHome)) {
						nextCandidate = normalizedHome;
					} else if (parent === "/" && !visited.has("/")) {
						nextCandidate = "/";
					}
					if (!nextCandidate) {
						allowInitialFallbackRef.current = false;
						setFolders([]);
						setErrorMessage(errorText(error));
						setStatus("error");
						return;
					}
					target = nextCandidate;
				}
			}
		};

		void load();
		return () => {
			cancelled = true;
		};
	}, [currentDir, listFolders, normalizedHome, reloadNonce]);

	const dedupedRoots = useMemo(() => {
		const seen = new Set<string>();
		const items: Array<{ label: string; path: string; kind: "home" | "git" | "folder" }> = [];
		const pushRoot = (root: FolderQuickRoot) => {
			const abs = resolveAbsFolderPath(root.path, normalizedHome);
			if (!abs || seen.has(abs)) return;
			seen.add(abs);
			items.push({ label: root.label, path: abs, kind: root.kind ?? "folder" });
		};
		pushRoot({ label: "~", path: normalizedHome, kind: "home" });
		if (quickRoots) {
			for (const root of quickRoots) pushRoot(root);
		}
		return items;
	}, [normalizedHome, quickRoots]);

	const breadcrumbs = useMemo(() => buildBreadcrumbs(currentDir, normalizedHome), [currentDir, normalizedHome]);

	const trimmedFilter = filter.trim();
	const filterStartsWithDot = trimmedFilter.startsWith(".");
	const effectiveShowHidden = showHidden || filterStartsWithDot;

	const hiddenCount = useMemo(() => folders.filter((name) => name.startsWith(".")).length, [folders]);

	const visibleFolders = useMemo(() => {
		const lower = trimmedFilter.toLowerCase();
		const filtered = folders.filter((name) => {
			if (!effectiveShowHidden && name.startsWith(".")) return false;
			if (!lower) return true;
			return name.toLowerCase().includes(lower);
		});
		if (!lower) return filtered;
		return [...filtered].sort((a, b) => {
			const aStarts = a.toLowerCase().startsWith(lower) ? 0 : 1;
			const bStarts = b.toLowerCase().startsWith(lower) ? 0 : 1;
			if (aStarts !== bStarts) return aStarts - bStarts;
			return compareFolderNames(a, b);
		});
	}, [folders, effectiveShowHidden, trimmedFilter]);

	const activeHighlighted = highlightedName && visibleFolders.includes(highlightedName) ? highlightedName : null;
	const activeHighlightedIndex = activeHighlighted ? visibleFolders.indexOf(activeHighlighted) : -1;
	const selectedTargetPath = activeHighlighted ? joinPath(currentDir, activeHighlighted) : currentDir;
	const canGoUp = currentDir !== "/";

	const optionId = (index: number) => `${baseId}-opt-${index}`;

	useEffect(() => {
		if (activeHighlightedIndex < 0) return;
		const el = document.getElementById(`${baseId}-opt-${activeHighlightedIndex}`);
		el?.scrollIntoView?.({ block: "nearest" });
	}, [activeHighlightedIndex, baseId]);

	const navigateTo = (nextDir: string) => {
		allowInitialFallbackRef.current = false;
		skipFetchForDirRef.current = null;
		const normalized = normalizeFolderPath(nextDir) || "/";
		if (normalized === currentDir) {
			setHighlightedName(null);
			return;
		}
		setCurrentDir(normalized);
		setFilter("");
		setHighlightedName(null);
		filterRef.current?.focus();
	};

	const enterFolder = (name: string) => {
		navigateTo(joinPath(currentDir, name));
	};

	const goUp = () => {
		if (!canGoUp) return;
		navigateTo(dirName(currentDir));
	};

	const retry = () => {
		allowInitialFallbackRef.current = false;
		skipFetchForDirRef.current = null;
		setReloadNonce((n) => n + 1);
	};

	const confirmSelection = () => {
		if (status === "error") return;
		onSelect(selectedTargetPath);
	};

	const copyCurrentPath = () => {
		if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
		void navigator.clipboard.writeText(currentDir).then(
			() => {
				setCopied(true);
				if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
				copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
			},
			() => {},
		);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		const isFilterInput = event.target === filterRef.current;

		if (event.key === "ArrowDown") {
			if (visibleFolders.length === 0) return;
			event.preventDefault();
			const nextIndex = activeHighlightedIndex < 0 ? 0 : Math.min(activeHighlightedIndex + 1, visibleFolders.length - 1);
			setHighlightedName(visibleFolders[nextIndex] ?? null);
			return;
		}

		if (event.key === "ArrowUp") {
			if (activeHighlightedIndex < 0) return;
			event.preventDefault();
			if (activeHighlightedIndex === 0) {
				setHighlightedName(null);
			} else {
				setHighlightedName(visibleFolders[activeHighlightedIndex - 1] ?? null);
			}
			return;
		}

		if (event.key === "ArrowRight") {
			if (!activeHighlighted) return;
			if (isFilterInput && filterRef.current) {
				const input = filterRef.current;
				const atEnd = input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
				if (!atEnd) return;
			}
			event.preventDefault();
			enterFolder(activeHighlighted);
			return;
		}

		if (event.key === "ArrowLeft" && !isFilterInput && canGoUp) {
			event.preventDefault();
			goUp();
			return;
		}

		if (event.key === "Backspace" && filter === "" && canGoUp) {
			event.preventDefault();
			goUp();
			return;
		}

		if (event.key === "Enter") {
			event.preventDefault();
			if (activeHighlighted) {
				enterFolder(activeHighlighted);
			} else {
				confirmSelection();
			}
		}
	};

	const displayCurrentPath = homePath(currentDir, normalizedHome);
	const displaySelectedPath = homePath(selectedTargetPath, normalizedHome);

	return (
		<DialogContent
			forceBackdrop
			backdropClassName="z-[60]"
			className="z-[60] max-w-[520px] overflow-hidden p-0"
			data-dialog="folder-picker"
		>
			{/* Header */}
			<div className="flex items-start justify-between gap-2 border-b border-line px-4 pt-3.5 pb-2.5">
				<div className="min-w-0">
					<DialogTitle>{title ?? `Browse folders on ${nodeName}`}</DialogTitle>
					<DialogDescription className="mt-0.5 text-[12px]">
						Click a folder to highlight, double-click or press Enter to open.
					</DialogDescription>
				</div>
				<DialogClose
					render={<Button type="button" variant="ghost" size="sm" className="h-6 w-6 px-0 text-muted hover:text-ink" aria-label="Close" />}
				>
					<Icons.close size={14} />
				</DialogClose>
			</div>

			{notice && (
				<div
					role="alert"
					data-folder-picker-notice=""
					className="flex items-center gap-1.5 border-b border-line bg-red-soft px-4 py-1.5 text-[12px] text-red"
				>
					<Icons.alert size={13} className="shrink-0" />
					<span className="min-w-0 truncate" title={notice}>
						{notice}
					</span>
				</div>
			)}

			{/* Breadcrumb + Up + Copy bar */}
			<div className="flex items-center gap-1.5 border-b border-line bg-soft px-3 py-1.5">
				<Button
					type="button"
					variant="outline"
					size="default"
					disabled={!canGoUp}
					onClick={goUp}
					aria-label="Parent folder"
					title={canGoUp ? `Go up to ${homePath(dirName(currentDir), normalizedHome)} (Backspace)` : "At filesystem root"}
					className="h-7 gap-1 px-2 font-mono text-[12px]"
					data-folder-picker-up=""
				>
					<ArrowUpIcon size={12} />
					<span>..</span>
				</Button>

				<nav
					aria-label="Breadcrumb"
					className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto py-0.5"
					data-folder-picker-breadcrumbs=""
				>
					{breadcrumbs.map((segment, index) => {
						const isCurrent = index === breadcrumbs.length - 1;
						return (
							<span key={segment.path} className="inline-flex shrink-0 items-center gap-0.5">
								{index > 0 && <ChevronRightIcon size={11} className="shrink-0 text-subtle" />}
								<button
									type="button"
									onClick={() => navigateTo(segment.path)}
									aria-current={isCurrent ? "location" : undefined}
									title={segment.path}
									data-breadcrumb-path={segment.path}
									className={cn(
										"h-6 shrink-0 rounded-[4px] px-1.5 font-mono text-[12px] transition-colors duration-[120ms] outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
										isCurrent ? "bg-accent-soft font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink",
									)}
								>
									{segment.label}
								</button>
							</span>
						);
					})}
				</nav>

				<button
					type="button"
					onClick={copyCurrentPath}
					aria-label={copied ? "Path copied" : "Copy current path"}
					title={copied ? "Copied" : `Copy ${currentDir}`}
					data-folder-picker-copy=""
					className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
				>
					{copied ? <Icons.check size={13} className="text-green-glyph" /> : <Icons.copy size={13} />}
				</button>
			</div>

			{/* Quick-jump strip */}
			{dedupedRoots.length > 0 && (
				<div
					role="group"
					className="flex items-center gap-1 overflow-x-auto border-b border-line px-3 py-1.5"
					aria-label="Quick places"
					data-folder-picker-quick-roots=""
				>
					{dedupedRoots.map((root) => {
						const isActive = currentDir === root.path;
						return (
							<button
								key={root.path}
								type="button"
								onClick={() => navigateTo(root.path)}
								title={homePath(root.path, normalizedHome)}
								aria-current={isActive ? "location" : undefined}
								data-quick-root={root.path}
								className={cn(
									"inline-flex h-6 shrink-0 items-center gap-1.5 rounded-[4px] px-2 text-[12px] transition-colors duration-[120ms] outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
									isActive ? "bg-accent-soft font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink",
								)}
							>
								{root.kind === "home" ? (
									<HomeIcon size={12} className="shrink-0" />
								) : root.kind === "git" ? (
									<Icons.branch size={12} className="shrink-0" />
								) : (
									<Icons.folder size={12} className="shrink-0" />
								)}
								<span className="max-w-[140px] truncate">{root.label}</span>
							</button>
						);
					})}
				</div>
			)}

			{/* Live filter & hidden dotfiles toggle */}
			<div className="flex items-center gap-1.5 border-b border-line px-3 py-2">
				<div className="relative min-w-0 flex-1">
					<Icons.search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-subtle" />
					<Input
						ref={filterRef}
						value={filter}
						onValueChange={(next) => {
							setFilter(next);
							setHighlightedName(null);
						}}
						onKeyDown={handleKeyDown}
						placeholder="Filter folders…"
						aria-label="Filter folders"
						spellCheck={false}
						autoComplete="off"
						autoFocus
						className="pl-7 pr-7 font-sans text-[12px]"
						data-folder-picker-filter=""
					/>
					{filter.length > 0 && (
						<button
							type="button"
							onClick={() => {
								setFilter("");
								setHighlightedName(null);
								filterRef.current?.focus();
							}}
							aria-label="Clear filter"
							className="absolute top-1/2 right-1.5 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-[3px] text-subtle hover:bg-hover hover:text-ink"
						>
							<Icons.close size={11} />
						</button>
					)}
				</div>

				<button
					type="button"
					aria-pressed={showHidden}
					onClick={() => setShowHidden((prev) => !prev)}
					title={showHidden ? "Hide dotfiles" : "Show hidden folders (dotfiles)"}
					data-folder-picker-hidden-toggle=""
					className={cn(
						"inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[4px] border px-2 text-[12px] font-medium transition-colors duration-[120ms] outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
						effectiveShowHidden
							? "border-accent bg-accent-soft text-ink"
							: "border-line-strong bg-raised text-muted hover:bg-hover hover:text-ink",
					)}
				>
					<Icons.eye size={13} />
					<span>Hidden</span>
				</button>
			</div>

			{/* Folder list body */}
			<div className="h-[248px] overflow-y-auto px-1.5 py-1.5">
				{status === "loading" ? (
					<div className="space-y-1.5 px-2 py-2" role="status" data-folder-picker-loading="">
						<div className="text-[12px] text-muted">Loading folders in {displayCurrentPath}…</div>
						<div className="h-6 w-3/4 rounded-[4px] bg-skeleton/70" />
						<div className="h-6 w-1/2 rounded-[4px] bg-skeleton/55" />
						<div className="h-6 w-2/3 rounded-[4px] bg-skeleton/40" />
					</div>
				) : status === "error" ? (
					<div className="flex h-full flex-col items-start justify-center px-3 py-4" role="alert" data-folder-picker-error="">
						<div className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
							<Icons.alert size={14} className="shrink-0 text-red" />
							<span>Cannot read directory</span>
						</div>
						<p className="mt-1 break-all font-mono text-[12px] text-red">{errorMessage ?? "Permission denied or folder not found."}</p>
						<div className="mt-3 flex flex-wrap items-center gap-1.5">
							<Button type="button" variant="outline" size="sm" onClick={retry}>
								Retry
							</Button>
							{canGoUp && (
								<Button type="button" variant="outline" size="sm" onClick={goUp}>
									Go up
								</Button>
							)}
							{currentDir !== normalizedHome && (
								<Button type="button" variant="ghost" size="sm" onClick={() => navigateTo(normalizedHome)}>
									Go to Home
								</Button>
							)}
						</div>
					</div>
				) : visibleFolders.length === 0 ? (
					<div className="flex h-full flex-col items-center justify-center px-4 text-center" data-folder-picker-empty="">
						<Icons.folder size={18} className="text-subtle" />
						{trimmedFilter ? (
							<>
								<p className="mt-1.5 text-[13px] font-medium text-ink">No matching folders</p>
								<p className="mt-0.5 text-[12px] text-muted">
									No subfolders match <span className="font-mono text-ink">{trimmedFilter}</span> in {displayCurrentPath}.
								</p>
								<Button
									type="button"
									variant="outline"
									size="sm"
									className="mt-2.5"
									onClick={() => {
										setFilter("");
										filterRef.current?.focus();
									}}
								>
									Clear filter
								</Button>
							</>
						) : (
							<>
								<p className="mt-1.5 text-[13px] font-medium text-ink">No subfolders</p>
								<p className="mt-0.5 text-[12px] text-muted">
									{hiddenCount > 0 && !effectiveShowHidden
										? `${hiddenCount} hidden ${hiddenCount === 1 ? "folder is" : "folders are"} hidden.`
										: "You can select this directory directly."}
								</p>
								{hiddenCount > 0 && !effectiveShowHidden && (
									<Button type="button" variant="outline" size="sm" className="mt-2.5" onClick={() => setShowHidden(true)}>
										Show hidden folders
									</Button>
								)}
							</>
						)}
					</div>
				) : (
					<div
						ref={listboxRef}
						role="listbox"
						tabIndex={0}
						aria-label={`Folders in ${displayCurrentPath}`}
						aria-activedescendant={activeHighlightedIndex >= 0 ? optionId(activeHighlightedIndex) : undefined}
						onKeyDown={handleKeyDown}
						className="space-y-0.5 outline-none"
						data-folder-picker-list=""
					>
						{visibleFolders.map((name, index) => {
							const isHighlighted = name === activeHighlighted;
							const isDot = name.startsWith(".");
							return (
								<div
									key={name}
									id={optionId(index)}
									role="option"
									tabIndex={-1}
									aria-label={name}
									aria-selected={isHighlighted}
									data-folder-option={name}
									onClick={() => setHighlightedName(name)}
									onDoubleClick={() => enterFolder(name)}
									className={cn(
										"group flex h-7 items-center gap-2 rounded-[4px] px-2 text-[12px] transition-colors duration-[120ms] select-none",
										isHighlighted ? "bg-accent-soft font-medium text-ink" : "text-ink hover:bg-menu-hi",
									)}
								>
									<Icons.folder size={14} className={cn("shrink-0", isHighlighted ? "text-ink" : "text-muted")} />
									<span className={cn("min-w-0 flex-1 truncate font-mono text-[12px]", isDot && !isHighlighted && "text-muted")}>
										{name}
									</span>
									<button
										type="button"
										tabIndex={-1}
										aria-label={`Open ${name}`}
										title={`Open ${name}`}
										onClick={(event) => {
											event.stopPropagation();
											enterFolder(name);
										}}
										className={cn(
											"inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[3px] text-subtle transition-opacity duration-[120ms] hover:bg-hover hover:text-ink",
											isHighlighted ? "opacity-100" : "opacity-0 group-hover:opacity-100",
										)}
									>
										<ChevronRightIcon size={12} />
									</button>
								</div>
							);
						})}
					</div>
				)}
			</div>

			{/* Footer with unambiguous target path preview and actions */}
			<div className="border-t border-line bg-soft px-4 py-2.5">
				<div className="flex items-center justify-between gap-2 text-[11px] text-subtle">
					<div className="flex items-center gap-1.5">
						<span>{activeHighlighted ? "Selected subfolder" : "Current folder"}</span>
						{activeHighlighted && (
							<button
								type="button"
								onClick={() => setHighlightedName(null)}
								className="text-muted underline-offset-2 hover:text-ink hover:underline"
								data-folder-picker-clear-selection=""
							>
								Use current instead
							</button>
						)}
					</div>
					{status === "ready" && (
						<span className="tabular-nums">
							{visibleFolders.length} {visibleFolders.length === 1 ? "folder" : "folders"}
						</span>
					)}
				</div>
				<div className="mt-0.5 truncate font-mono text-[12px] text-ink" title={selectedTargetPath} data-folder-picker-selection="">
					{displaySelectedPath}
				</div>
				<div className="mt-2.5 flex items-center justify-end gap-2">
					<DialogClose render={<Button type="button" variant="outline" />} data-folder-picker-cancel="">
						Cancel
					</DialogClose>
					<Button type="button" onClick={confirmSelection} disabled={status === "error"} data-folder-picker-confirm="">
						{confirmLabel ?? "Select Folder"}
					</Button>
				</div>
			</div>
		</DialogContent>
	);
}
