import { Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { cn, Dialog, DialogContent, Input, StatusDot } from "../../components/ui";
import { type CommandPaletteItem, filterCommandPaletteItems } from "./commandPaletteItems";

const ROW_CLASS =
	"flex w-full cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-ui transition-colors duration-100 select-none";

/**
 * The global Command Palette: a keyboard-first quick switcher over the workspace's already-loaded
 * agents, cloud conversations, bots, documents, rooms, fleet nodes, settings sections, and quick
 * actions. Pure presentation + navigation — the caller supplies the items and `open` intent; the
 * ⌘K/Ctrl+K chord is owned by the keymap's `commandPalette` action (see `useWorkspaceCommands`), so
 * this component only handles keys inside the palette itself.
 */
export function CommandPalette({
	open,
	onOpenChange,
	items,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	items: readonly CommandPaletteItem[];
}) {
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);

	const groups = useMemo(() => filterCommandPaletteItems(items, query), [items, query]);
	const flat = useMemo(() => groups.flatMap((group) => group.items), [groups]);

	useEffect(() => {
		if (open) {
			setQuery("");
			setActiveIndex(0);
		}
	}, [open]);

	useEffect(() => {
		if (!open) return;
		const el = listRef.current?.querySelector<HTMLElement>(`[data-cmdk-index="${activeIndex}"]`);
		el?.scrollIntoView?.({ block: "nearest" });
	}, [activeIndex, open]);

	const close = useCallback(() => onOpenChange(false), [onOpenChange]);

	const runItem = useCallback(
		(item: CommandPaletteItem | undefined) => {
			if (!item) return;
			close();
			item.run();
		},
		[close],
	);

	const onKeyDown = (event: React.KeyboardEvent) => {
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		if (event.key === "ArrowDown") {
			event.preventDefault();
			if (flat.length > 0) setActiveIndex((index) => (index + 1) % flat.length);
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			if (flat.length > 0) setActiveIndex((index) => (index - 1 + flat.length) % flat.length);
		} else if (event.key === "Enter") {
			event.preventDefault();
			runItem(flat[activeIndex]);
		} else if (event.key === "Escape") {
			event.preventDefault();
			close();
		}
	};

	let flatIndex = -1;

	return (
		<Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
			<DialogContent
				aria-label="Command palette"
				initialFocus={inputRef}
				onKeyDown={onKeyDown}
				className="top-[12vh] flex max-h-[70vh] w-[min(600px,calc(100%-48px))] max-w-[600px] translate-y-0 flex-col overflow-hidden p-0"
				data-command-palette=""
			>
				<div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3">
					<Search {...uiIcon(14)} className="shrink-0 text-subtle" />
					<Input
						ref={inputRef}
						value={query}
						onChange={(event) => {
							setQuery(event.target.value);
							setActiveIndex(0);
						}}
						placeholder="Search or jump to…"
						aria-label="Search commands and places"
						className="h-full min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 shadow-none focus:border-transparent focus:shadow-none"
						data-command-palette-input=""
					/>
					<span className="shrink-0 font-mono text-meta text-subtle select-none">Esc</span>
				</div>

				<div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1.5" data-command-palette-results="">
					{flat.length === 0 ? (
						<p className="px-3 py-3 text-talk text-muted" data-command-palette-empty="">
							No matching results
						</p>
					) : (
						groups.map((group) => (
							<div key={group.group} role="group" aria-label={group.group}>
								<p className="px-2.5 pt-2 pb-1 text-meta font-medium text-subtle select-none first:pt-1">{group.group}</p>
								{group.items.map((item) => {
									flatIndex += 1;
									const index = flatIndex;
									const active = index === activeIndex;
									return (
										<div
											key={item.id}
											// biome-ignore lint/a11y/useFocusableInteractive: the search input owns keyboard focus; rows are mouse targets synced to the active index.
											role="option"
											aria-selected={active}
											data-cmdk-index={index}
											data-command-palette-item={item.id}
											className={cn(ROW_CLASS, active ? "bg-soft text-ink" : "text-ink/90 hover:bg-hover/60")}
											onMouseEnter={() => setActiveIndex(index)}
											onClick={() => runItem(item)}
										>
											<span className="flex w-3.5 shrink-0 items-center justify-center">
												{item.tone ? (
													<StatusDot tone={item.tone} size="sm" label={item.statusLabel ?? item.title} />
												) : (
													<span className="inline-block size-1.5 rounded-full bg-subtle" aria-hidden="true" />
												)}
											</span>
											<span className="min-w-0 truncate">{item.title}</span>
											{item.subtitle && <span className="min-w-0 truncate text-meta text-muted">{item.subtitle}</span>}
											{item.hint && <span className="ml-auto shrink-0 text-meta text-faint">{item.hint}</span>}
										</div>
									);
								})}
							</div>
						))
					)}
				</div>

				<div className="shrink-0 border-t border-line px-3 py-1.5 text-meta text-subtle select-none">↑↓ Navigate · ↵ Open · Esc Close</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * Toggles the palette for the keymap's `commandPalette` action. Registered as the `commandPalette`
 * page command (see `useWorkspaceCommands`), so the single `useKeyDispatch` capture listener owns
 * the chord — there is no second shortcut registry. The dispatcher's own guards apply: no firing
 * during IME composition, and nothing while another modal dialog is open.
 */
export function toggleCommandPalette(setOpen: (next: boolean | ((prev: boolean) => boolean)) => void): void {
	setOpen((prev) => !prev);
}
