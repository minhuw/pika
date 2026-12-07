import { useEffect, useId, useMemo, useRef, useState } from "react";
import { cx } from "../components/ui";
import { Dialog, DialogContent } from "../components/ui-shadcn/dialog";
import { NodeRequestError } from "./channel";
import { homePath, paneCwd } from "./client";
import { sanitize, type TerminalInfo } from "./contract";
import { sharedFileListCache, type FileListCache } from "./file-list-cache";
import { joinPath, type NodeFiles } from "./files";
import { rankPaths } from "./fuzzy";
import { rootFor } from "./tree";
import { useDelayedPending } from "./workspace/useDelayedPending";

type Listing =
	| { status: "loading" }
	| { status: "ready"; root: string; paths: readonly string[]; truncated: boolean }
	| { status: "failed"; root?: string; message: string };

const SHOWN = 50;

/**
 * Quick open: a fuzzy finder over the files of the worktree on screen (`root`), or, without one ("Other"), of the
 * innermost of the node's worktrees (`roots`) holding the pane's cwd, else of that cwd; backed by the shared SWR
 * `FileListCache` so warm openings render at 0ms while silently revalidating stale roots. Enter opens the file.
 */
export function QuickOpen({
	files,
	terminal,
	root: place,
	roots = [],
	home,
	cache = sharedFileListCache,
	onPick,
	onClose,
}: {
	files: NodeFiles;
	/** The pane on screen, whose worktree is listed without `root`. */
	terminal?: TerminalInfo;
	/** The folder to list: the worktree on screen. */
	root?: string;
	/** The node's worktrees and folders, to find the pane's in. */
	roots?: readonly string[];
	home: string;
	/** Optional override for the shared SWR file list cache (primarily for tests). */
	cache?: FileListCache;
	onPick: (path: string) => void;
	onClose: () => void;
}) {
	const [listing, setListing] = useState<Listing>(() => {
		const knownRoot = place ?? (!terminal ? rootFor(roots.map((path) => ({ path })), undefined, home) : undefined);
		if (knownRoot) {
			const cached = cache.peek(files, knownRoot, { home });
			if (cached) {
				return { status: "ready", root: cached.root, paths: cached.paths, truncated: cached.truncated };
			}
		}
		return { status: "loading" };
	});
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState(0);
	const input = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLUListElement>(null);
	const listId = useId();
	const showLoading = useDelayedPending(listing.status === "loading");

	useEffect(() => {
		let current = true;
		void (async () => {
			let root: string | undefined;
			let hadWarmHit = false;
			try {
				if (place) root = place;
				else {
					const cwd = terminal ? await paneCwd((type, params) => files.request(type, params), terminal) : undefined;
					root = rootFor(roots.map((path) => ({ path })), cwd, home);
				}
				const warm = cache.peek(files, root, { home });
				if (warm && current) {
					hadWarmHit = true;
					setListing({ status: "ready", root: warm.root, paths: warm.paths, truncated: warm.truncated });
				}
				const listed = await cache.get(files, root, {
					home,
					onUpdate: (fresh) => {
						if (current) {
							setListing({ status: "ready", root: fresh.root, paths: fresh.paths, truncated: fresh.truncated });
						}
					},
				});
				if (current) {
					setListing({ status: "ready", root: listed.root, paths: listed.paths, truncated: listed.truncated });
				}
			} catch (error) {
				if (!current || hadWarmHit) return;
				const message =
					error instanceof NodeRequestError && error.code === "unsupported"
						? "This pika-node has no fs.list; update it to use quick open."
						: error instanceof NodeRequestError
							? `${error.code}: ${error.message}`
							: error instanceof Error
								? error.message
								: String(error);
				setListing({ status: "failed", ...(root ? { root } : {}), message });
			}
		})();
		return () => {
			current = false;
		};
		// Listed once per opening: the pane's later status changes do not list again.
	}, [cache, files, home]);

	const paths = listing.status === "ready" ? listing.paths : undefined;
	const results = useMemo(() => (paths ? rankPaths(query, paths, SHOWN) : []), [paths, query]);
	const active = Math.min(selected, Math.max(0, results.length - 1));

	useEffect(() => {
		list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
	}, [active]);

	const pick = (index: number) => {
		const result = results[index];
		if (!result || listing.status !== "ready") return;
		onPick(joinPath(listing.root, result.path));
	};

	const root = listing.status === "loading" ? undefined : listing.root;

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				aria-label="Open a file"
				initialFocus={input}
				className="top-[12vh] flex max-h-[70vh] max-w-[640px] translate-y-0 flex-col overflow-hidden p-0"
				data-quick-open=""
			>
				<input
					ref={input}
					className="h-10 shrink-0 border-b border-line bg-transparent px-3 text-[14px] outline-none"
					placeholder={root ? `Open a file in ${homePath(sanitize(root), home)}` : "Open a file"}
					aria-label="File name"
					role="combobox"
					aria-expanded="true"
					aria-controls={listId}
					aria-activedescendant={results.length ? `${listId}-${active}` : undefined}
					value={query}
					onChange={(event) => {
						setQuery(event.target.value);
						setSelected(0);
					}}
					onKeyDown={(event) => {
						if (event.key === "Escape") {
							event.preventDefault();
							onClose();
						} else if (event.key === "ArrowDown" || (event.ctrlKey && event.key === "n")) {
							event.preventDefault();
							setSelected(Math.min(active + 1, results.length - 1));
						} else if (event.key === "ArrowUp" || (event.ctrlKey && event.key === "p")) {
							event.preventDefault();
							setSelected(Math.max(active - 1, 0));
						} else if (event.key === "Enter") {
							event.preventDefault();
							pick(active);
						}
					}}
					data-quick-open-input=""
				/>
				{listing.status === "loading" && showLoading && (
					<p className="px-3 py-2 text-[13px] text-muted" role="status">
						Listing files…
					</p>
				)}
				{listing.status === "failed" && <p className="px-3 py-2 text-[13px] text-red">{listing.message}</p>}
				{listing.status === "ready" && results.length === 0 && (
					<p className="px-3 py-2 text-[13px] text-muted">{listing.paths.length ? "No file matches." : "No files here."}</p>
				)}
				<ul ref={list} id={listId} role="listbox" className="min-h-0 overflow-y-auto py-1" data-quick-open-results={results.length}>
					{results.map((result, index) => {
						const slash = result.path.lastIndexOf("/");
						const name = sanitize(result.path.slice(slash + 1));
						const dir = slash > 0 ? sanitize(result.path.slice(0, slash)) : "";
						return (
							<li
								key={result.path}
								id={`${listId}-${index}`}
								role="option"
								aria-selected={index === active}
								data-index={index}
								data-path={result.path}
								className={cx("flex cursor-pointer items-baseline gap-2 px-3 py-1 text-[13px]", index === active && "bg-hover")}
								onMouseMove={() => index !== active && setSelected(index)}
								onClick={() => pick(index)}
							>
								<span className="shrink-0 font-medium">{name}</span>
								<span className="min-w-0 truncate text-[12px] text-muted">{dir}</span>
							</li>
						);
					})}
				</ul>
				{listing.status === "ready" && listing.truncated && (
					<p className="shrink-0 border-t border-line px-3 py-1.5 text-[12px] text-muted">
						Only the first {listing.paths.length.toLocaleString("en")} files are searched.
					</p>
				)}
			</DialogContent>
		</Dialog>
	);
}
