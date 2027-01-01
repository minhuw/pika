/**
 * shadcn/ui's combobox (Base UI flavour, `registry/bases/base/ui/combobox.tsx`; MIT, see SHADCN-LICENSE), styled
 * with Pika's Graphite Flat Compact tokens. Supports both portaled popup mode (`ComboboxContent` wrapping
 * `ComboboxList`) and inline listbox mode (`<Combobox inline open>` with `ComboboxInput` + `ComboboxList` directly
 * inside an existing `Dialog` or `Popover`, e.g. QuickOpen and ModelPickerPopover).
 */
import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { Check } from "lucide-react";
import { uiIcon } from "../icons";
import { usePortalContainer } from "./portal";
import { cn } from "./utils";

const Combobox = ComboboxPrimitive.Root;
const ComboboxValue = ComboboxPrimitive.Value;
const ComboboxCollection = ComboboxPrimitive.Collection;
const useComboboxFilter = ComboboxPrimitive.useFilter;

const COMBOBOX_INPUT =
	"h-7 w-full min-w-0 rounded-sm border border-line-strong bg-raised px-2.5 font-sans font-normal text-ui text-ink outline-none placeholder:text-subtle focus:border-blue-glyph focus:shadow-[0_0_0_2px_var(--color-blue-soft)] disabled:cursor-default disabled:bg-soft disabled:text-faint disabled:placeholder:text-faint data-disabled:cursor-default data-disabled:bg-soft data-disabled:text-faint data-disabled:placeholder:text-faint aria-invalid:border-red-glyph";

function ComboboxInput({ className, ...props }: ComboboxPrimitive.Input.Props) {
	return (
		<ComboboxPrimitive.Input
			data-slot="combobox-input"
			className={typeof className === "function" ? (state) => cn(COMBOBOX_INPUT, className(state)) : cn(COMBOBOX_INPUT, className)}
			{...props}
		/>
	);
}

function ComboboxTrigger({ className, ...props }: ComboboxPrimitive.Trigger.Props) {
	const base =
		"inline-flex shrink-0 cursor-default items-center justify-center text-muted outline-none transition-colors hover:text-ink disabled:pointer-events-none disabled:text-faint data-disabled:pointer-events-none data-disabled:text-faint";
	return (
		<ComboboxPrimitive.Trigger
			data-slot="combobox-trigger"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		/>
	);
}

const COMBOBOX_POPUP =
	"surface-popover z-50 max-h-(--available-height) min-w-(--anchor-width) origin-(--transform-origin) overflow-x-hidden overflow-y-auto p-1 text-ui text-ink outline-none transition-[opacity,scale,translate] duration-(--dur-enter) ease-(--ease-out-expo) data-starting-style:opacity-0 data-starting-style:scale-[var(--scale-pop)] data-[side=top]:data-starting-style:translate-y-1 data-[side=bottom]:data-starting-style:-translate-y-1 data-[side=right]:data-starting-style:-translate-x-1 data-[side=inline-end]:data-starting-style:-translate-x-1 data-[side=left]:data-starting-style:translate-x-1 data-[side=inline-start]:data-starting-style:translate-x-1 data-ending-style:opacity-0 data-ending-style:scale-[0.985] data-ending-style:duration-(--dur-exit) data-ending-style:ease-(--ease-exit) data-instant:duration-0 motion-reduce:transition-none";

function ComboboxContent({
	anchor,
	align = "start",
	alignOffset = 0,
	side = "bottom",
	sideOffset = 4,
	collisionPadding = 8,
	keepMounted,
	className,
	...props
}: ComboboxPrimitive.Popup.Props &
	Pick<ComboboxPrimitive.Positioner.Props, "anchor" | "align" | "alignOffset" | "side" | "sideOffset" | "collisionPadding"> & {
		keepMounted?: boolean;
	}) {
	const container = usePortalContainer();
	return (
		<ComboboxPrimitive.Portal container={container} keepMounted={keepMounted}>
			<ComboboxPrimitive.Positioner
				data-slot="combobox-positioner"
				className="isolate z-50 outline-none"
				positionMethod="fixed"
				anchor={anchor}
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				collisionPadding={collisionPadding}
			>
				<ComboboxPrimitive.Popup
					data-slot="combobox-content"
					className={typeof className === "function" ? (state) => cn(COMBOBOX_POPUP, className(state)) : cn(COMBOBOX_POPUP, className)}
					{...props}
				/>
			</ComboboxPrimitive.Positioner>
		</ComboboxPrimitive.Portal>
	);
}

function ComboboxList({ className, ...props }: ComboboxPrimitive.List.Props) {
	const base = "min-h-0 overflow-y-auto outline-none empty:hidden";
	return (
		<ComboboxPrimitive.List
			data-slot="combobox-list"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		/>
	);
}

const COMBOBOX_ITEM =
	"group/combobox-item relative flex min-h-7 w-full cursor-default items-center gap-2 rounded-sm px-2 py-1 text-left text-ui text-ink transition-colors duration-(--dur-hover) ease-(--ease-standard) outline-none select-none motion-reduce:transition-none data-highlighted:bg-menu-hi data-disabled:pointer-events-none data-disabled:text-faint data-disabled:[&_*]:text-faint";

function ComboboxItem({ className, ...props }: ComboboxPrimitive.Item.Props) {
	return (
		<ComboboxPrimitive.Item
			data-slot="combobox-item"
			className={typeof className === "function" ? (state) => cn(COMBOBOX_ITEM, className(state)) : cn(COMBOBOX_ITEM, className)}
			{...props}
		/>
	);
}

function ComboboxItemIndicator({ className, children, ...props }: ComboboxPrimitive.ItemIndicator.Props) {
	const base = "inline-flex w-4 shrink-0 items-center justify-center text-ink";
	return (
		<ComboboxPrimitive.ItemIndicator
			data-slot="combobox-item-indicator"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		>
			{children ?? <Check {...uiIcon(14)} />}
		</ComboboxPrimitive.ItemIndicator>
	);
}

function ComboboxEmpty({ className, ...props }: ComboboxPrimitive.Empty.Props) {
	const base = "px-2.5 py-3 text-center text-ui text-muted empty:p-0";
	return (
		<ComboboxPrimitive.Empty
			data-slot="combobox-empty"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		/>
	);
}

function ComboboxGroup({ className, ...props }: ComboboxPrimitive.Group.Props) {
	return (
		<ComboboxPrimitive.Group
			data-slot="combobox-group"
			className={typeof className === "function" ? (state) => cn(className(state)) : cn(className)}
			{...props}
		/>
	);
}

function ComboboxGroupLabel({ className, ...props }: ComboboxPrimitive.GroupLabel.Props) {
	const base = "truncate px-2 pt-1.5 pb-1 text-meta font-semibold text-subtle first:pt-1";
	return (
		<ComboboxPrimitive.GroupLabel
			data-slot="combobox-group-label"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		/>
	);
}

function ComboboxSeparator({ className, ...props }: ComboboxPrimitive.Separator.Props) {
	const base = "mx-1.5 my-1 h-px bg-menu-line";
	return (
		<ComboboxPrimitive.Separator
			data-slot="combobox-separator"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		/>
	);
}

export {
	Combobox,
	ComboboxCollection,
	ComboboxContent,
	ComboboxEmpty,
	ComboboxGroup,
	ComboboxGroupLabel,
	ComboboxInput,
	ComboboxItem,
	ComboboxItemIndicator,
	ComboboxList,
	ComboboxSeparator,
	ComboboxTrigger,
	ComboboxValue,
	useComboboxFilter,
};
