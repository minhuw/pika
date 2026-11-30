import { useEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import { cx } from "./ui";
import { Popover, PopoverContent } from "./ui-shadcn/popover";

/** The menu's items, in the order arrow keys move through them. */
const MENU_ITEMS = "[role=menuitem]:not(:disabled), [role=menuitemcheckbox]:not(:disabled), [role=menuitemradio]:not(:disabled)";

/**
 * A compact filter control backed by a portaled, collision-flipped Base UI Popover (`@base-ui/react/popover`).
 * Active chips tint softly in the accent (`border-accent/45 bg-accent-soft text-accent`). While open, both the trigger
 * wrapper and portaled popup carry `data-filter-menu` so page-level Escape handlers leave dismissal to the menu.
 */
export function FilterChip({
	icon,
	label,
	value,
	mark,
	glyph,
	children,
}: {
	icon?: IconName;
	label: string;
	value?: string;
	/** A mark after the value, such as a model's logo. It is hidden from the button's name. */
	mark?: ReactNode;
	glyph?: ReactNode;
	children: (close: () => void) => ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const button = useRef<HTMLButtonElement>(null);
	const menu = useRef<HTMLDivElement>(null);

	// Opening moves focus to the first menu item when present so ArrowDown/ArrowUp and Enter work immediately.
	useEffect(() => {
		if (!open) return;
		const first = menu.current?.querySelector<HTMLElement>(MENU_ITEMS);
		if (first) first.focus({ preventScroll: true });
	}, [open]);

	const close = () => {
		const returnFocus = menu.current?.contains(document.activeElement);
		setOpen(false);
		if (returnFocus) button.current?.focus();
	};

	const onMenuKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			close();
			return;
		}
		const items = [...(menu.current?.querySelectorAll<HTMLElement>(MENU_ITEMS) ?? [])];
		const at = items.indexOf(document.activeElement as HTMLElement);
		const moves: Record<string, number> = {
			ArrowDown: (at + 1) % items.length,
			ArrowUp: (at - 1 + items.length) % items.length,
			Home: 0,
			End: items.length - 1,
		};
		const to = moves[event.key];
		if (to === undefined || !items.length) return;
		event.preventDefault();
		items[to]?.focus();
	};

	return (
		<div className="relative" data-filter-menu={open ? "" : undefined}>
			<button
				ref={button}
				type="button"
				aria-haspopup="true"
				aria-expanded={open}
				onClick={() => setOpen((current) => !current)}
				onKeyDown={(event) => {
					if (event.key === "ArrowDown" && !open) {
						event.preventDefault();
						setOpen(true);
					}
				}}
				title={value && glyph ? `${label}: ${value}` : undefined}
				className={cx(
					"flex h-7 items-center gap-1.5 rounded-sm border px-2.5 text-[13px] transition-colors duration-150",
					value
						? "border-accent/45 bg-accent-soft text-accent hover:border-accent/65"
						: "border-line-strong bg-raised text-ink hover:bg-hover",
				)}
			>
				{icon && <Icon name={icon} size={14} className={value ? "text-accent" : "text-muted"} />}
				<span className="flex min-w-0 items-center">
					{label}
					{value && (
						<span className={cx("font-medium", glyph ? "sr-only" : "inline-flex max-w-[180px] min-w-0 items-center gap-1")}>
							<span className="truncate">: {value}</span>
							{mark}
						</span>
					)}
				</span>
				{glyph && (
					<span aria-hidden="true" className="flex items-center">
						{glyph}
					</span>
				)}
				<svg
					width="10"
					height="10"
					viewBox="0 0 10 10"
					fill="none"
					stroke="currentColor"
					strokeWidth={1.4}
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
					className={cx("shrink-0 opacity-70 transition-transform duration-150", open && "rotate-180")}
				>
					<path d="M2.25 3.75 5 6.5l2.75-2.75" />
				</svg>
			</button>
			{open && (
				<Popover
					open
					modal={false}
					onOpenChange={(next, details) => {
						if (next) return;
						if (details.reason === "outside-press" && button.current?.contains(details.event.target as Node)) return;
						close();
					}}
				>
					<PopoverContent
						ref={menu}
						anchor={button.current}
						role="menu"
						aria-label={label}
						data-filter-menu=""
						onKeyDown={onMenuKey}
						initialFocus={false}
						finalFocus={false}
						className="menu-in max-h-80 min-w-[220px] p-1"
					>
						{children(() => setOpen(false))}
					</PopoverContent>
				</Popover>
			)}
		</div>
	);
}

/** A filter choice: `value` goes in the URL, `label` is what the menu and the chip show. */
export interface FilterOption {
	value: string;
	label: string;
}

/** Options whose label is their value, as for projects and models. */
export function plainOptions(values: readonly string[]): FilterOption[] {
	return values.map((value) => ({ value, label: value }));
}

/** The label of the selected value, or the value itself when the options do not list it (yet). */
export function optionLabel(options: readonly FilterOption[], value: string | null | undefined): string | undefined {
	if (!value) return undefined;
	return options.find((option) => option.value === value)?.label ?? value;
}

export function MenuOption({ selected, onSelect, children }: { selected?: boolean; onSelect: () => void; children: ReactNode }) {
	return (
		<button
			type="button"
			role="menuitemradio"
			aria-checked={selected ?? false}
			onClick={onSelect}
			className={cx(
				"flex h-7 w-full items-center gap-2 rounded-[4px] px-2 text-left text-[13px] text-ink outline-none hover:bg-menu-hi focus-visible:bg-menu-hi",
				selected && "font-medium",
			)}
		>
			<span className="flex w-3.5 shrink-0 items-center justify-center text-accent" aria-hidden="true">
				{selected ? (
					<>
						<span className="sr-only">✓</span>
						<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
							<path d="M3.5 8.4 6.6 11.4 12.5 4.6" />
						</svg>
					</>
				) : null}
			</span>
			<span className="min-w-0 truncate">{children}</span>
		</button>
	);
}

/** A choice in a menu that allows several: it toggles, and the menu stays open. */
export function MenuCheck({
	checked,
	onToggle,
	children,
	...rest
}: { checked: boolean; onToggle: () => void; children: ReactNode } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "children" | "role" | "type">) {
	return (
		<button
			{...rest}
			type="button"
			role="menuitemcheckbox"
			aria-checked={checked}
			onClick={onToggle}
			className="flex h-8 w-full items-center gap-2.5 rounded-[4px] px-2 text-left text-[13px] text-ink outline-none hover:bg-menu-hi focus-visible:bg-menu-hi"
		>
			<span
				aria-hidden="true"
				className={cx(
					"flex size-3.5 shrink-0 items-center justify-center rounded-[3px] border transition-colors duration-150",
					checked ? "border-accent bg-accent text-on-accent" : "border-line-strong bg-raised",
				)}
			>
				{checked && <Icon name="check" size={10} />}
			</span>
			{children}
		</button>
	);
}
