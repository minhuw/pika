/** A list that floats at the caret while the editor keeps the focus: arrows choose, Enter and Tab take, Escape closes. */
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "../../../components/ui";

/** The highest the list gets, with its distance to the line. */
const ROOM_PX = 300;

export function CaretMenu<T>({
	label,
	name,
	keys,
	rect,
	query,
	items,
	keyOf,
	row,
	note,
	width,
	onChoose,
	onClose,
}: {
	label: string;
	/** For `data-<name>-menu`. */
	name: string;
	/** The editor, whose keys the list takes. */
	keys: HTMLElement;
	rect: () => DOMRect;
	/** Another one starts at the first item again. */
	query: string;
	items: readonly T[];
	keyOf: (item: T) => string;
	row: (item: T) => ReactNode;
	/** In place of the items, or below them. */
	note?: string | undefined;
	width: number;
	onChoose: (item: T) => void;
	onClose: () => void;
}) {
	const [chosen, setChosen] = useState({ query, index: 0 });
	// Items can become fewer while an answer comes.
	const index = chosen.query === query ? Math.min(chosen.index, Math.max(0, items.length - 1)) : 0;
	const listRef = useRef<HTMLDivElement>(null);
	const choose = (to: number) => setChosen({ query, index: to });
	const latest = useRef({ items, index, choose, onChoose, onClose });
	latest.current = { items, index, choose, onChoose, onClose };
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.isComposing || event.keyCode === 229) return;
			const now = latest.current;
			const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
			const { length } = now.items;
			if (step) {
				if (length > 0) now.choose((now.index + step + length) % length);
			} else if (event.key === "Enter" || event.key === "Tab") {
				const item = now.items[now.index];
				if (item !== undefined) now.onChoose(item);
			} else if (event.key === "Escape") now.onClose();
			else return;
			event.preventDefault();
			event.stopPropagation();
		};
		keys.addEventListener("keydown", onKey, true);
		return () => keys.removeEventListener("keydown", onKey, true);
	}, [keys]);
	useLayoutEffect(() => {
		listRef.current?.children[index]?.scrollIntoView({ block: "nearest" });
	}, [index]);
	const at = rect();
	const above = at.bottom + ROOM_PX > window.innerHeight;
	return (
		<div
			className="surface-popover fixed z-50 flex max-h-[284px] flex-col overflow-y-auto p-1"
			style={{
				width,
				left: Math.max(4, Math.min(at.left, window.innerWidth - width - 12)),
				...(above ? { bottom: window.innerHeight - at.top + 4 } : { top: at.bottom + 4 }),
			}}
			{...{ [`data-${name}-menu`]: "" }}
		>
			<div ref={listRef} role="listbox" aria-label={label}>
				{items.map((item, i) => (
					<div
						key={keyOf(item)}
						role="option"
						tabIndex={-1}
						aria-selected={i === index}
						onMouseDown={(event) => {
							event.preventDefault();
							onChoose(item);
						}}
						onMouseMove={() => i !== index && choose(i)}
						className={cn("flex h-7 cursor-default items-center gap-2 rounded-xs px-2 text-ui text-ink", i === index && "bg-menu-hi")}
					>
						{row(item)}
					</div>
				))}
			</div>
			{note && (
				<p role="status" className="px-2 py-1 text-meta text-subtle">
					{note}
				</p>
			)}
		</div>
	);
}
