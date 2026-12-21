import { Check, ChevronDown } from "lucide-react";
import { type ButtonHTMLAttributes, type ReactNode, useState } from "react";
import { Icon, type IconName, UI_ICON_STROKE } from "./icons";
import { cx } from "./ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui-shadcn/dropdown-menu";

/**
 * A compact filter control backed by a portaled, collision-flipped Base UI Menu (`ui-shadcn/dropdown-menu`).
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

	return (
		<div className="relative" data-filter-menu={open ? "" : undefined}>
			<DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
				<DropdownMenuTrigger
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
					<ChevronDown
						size={11}
						strokeWidth={UI_ICON_STROKE}
						absoluteStrokeWidth
						aria-hidden="true"
						className={cx("shrink-0 opacity-70 transition-transform duration-150", open && "rotate-180")}
					/>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					aria-label={label}
					data-filter-menu=""
					sideOffset={4}
					collisionPadding={8}
					onKeyDown={(event) => {
						// Let embedded form controls (e.g. Date inputs) receive typing and navigation keys; Escape still closes.
						if (event.key !== "Escape" && event.target instanceof HTMLElement && event.target.closest("input, textarea, select")) {
							event.preventBaseUIHandler();
						}
					}}
					className="max-h-80 min-w-[220px] p-1 text-[13px]"
				>
					{children(() => setOpen(false))}
				</DropdownMenuContent>
			</DropdownMenu>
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
		<DropdownMenuItem
			role="menuitemradio"
			aria-checked={selected ?? false}
			onClick={onSelect}
			className={cx("h-7 px-2 text-[13px]", selected && "font-medium")}
		>
			<span className="flex w-3.5 shrink-0 items-center justify-center text-accent" aria-hidden="true">
				{selected ? (
					<>
						<span className="sr-only">✓</span>
						<Check size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
					</>
				) : null}
			</span>
			<span className="min-w-0 truncate">{children}</span>
		</DropdownMenuItem>
	);
}

/** A choice in a menu that allows several: it toggles, and the menu stays open. */
export function MenuCheck({
	checked,
	onToggle,
	children,
	className,
	disabled,
	...rest
}: { checked: boolean; onToggle: () => void; children: ReactNode } & Omit<
	ButtonHTMLAttributes<HTMLButtonElement>,
	"onClick" | "children" | "role" | "type"
>) {
	return (
		<DropdownMenuItem
			role="menuitemcheckbox"
			aria-checked={checked}
			disabled={disabled}
			closeOnClick={false}
			onClick={onToggle}
			nativeButton
			render={<button type="button" {...rest} />}
			className={cx("h-8 gap-2.5 px-2 text-[13px]", className)}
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
		</DropdownMenuItem>
	);
}
