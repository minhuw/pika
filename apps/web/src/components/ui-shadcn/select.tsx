/**
 * shadcn/ui's select (Base UI flavour, `registry/bases/base/ui/select.tsx`; MIT, see SHADCN-LICENSE), styled with
 * Pika's Graphite Flat Compact tokens: compact `h-7` / `h-8` trigger in `border-line-strong bg-raised`, portaled
 * `.surface-popover` menu with 26 px borderless rows, neutral `bg-menu-hi` highlight, and Lucide check/chevron glyphs.
 */
import { Select as SelectPrimitive } from "@base-ui/react/select";
import { cva, type VariantProps } from "class-variance-authority";
import { Check, ChevronDown } from "lucide-react";
import { UI_ICON_STROKE } from "../icons";
import { usePortalContainer } from "./portal";
import { cn } from "./utils";

const Select = SelectPrimitive.Root;

const selectTriggerVariants = cva(
	"inline-flex w-full cursor-default items-center justify-between gap-2 rounded-[6px] border border-line-strong bg-raised px-2.5 text-ink outline-none select-none transition-colors duration-(--dur-hover) ease-(--ease-standard) hover:bg-hover focus-visible:border-accent disabled:cursor-default disabled:opacity-45 data-disabled:cursor-default data-disabled:opacity-45 motion-reduce:transition-none",
	{
		variants: {
			size: {
				sm: "h-7 text-[12px]",
				md: "h-8 text-[13px]",
			},
		},
		defaultVariants: { size: "sm" },
	},
);

function SelectTrigger({
	className,
	size,
	children,
	...props
}: SelectPrimitive.Trigger.Props & VariantProps<typeof selectTriggerVariants>) {
	return (
		<SelectPrimitive.Trigger
			data-slot="select-trigger"
			className={
				typeof className === "function"
					? (state) => cn(selectTriggerVariants({ size }), className(state))
					: cn(selectTriggerVariants({ size }), className)
			}
			{...props}
		>
			{children}
			<SelectIcon />
		</SelectPrimitive.Trigger>
	);
}

function SelectIcon({ className, children, ...props }: SelectPrimitive.Icon.Props) {
	return (
		<SelectPrimitive.Icon
			data-slot="select-icon"
			className={
				typeof className === "function"
					? (state) => cn("flex shrink-0 items-center text-muted", className(state))
					: cn("flex shrink-0 items-center text-muted", className)
			}
			{...props}
		>
			{children ?? <ChevronDown size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />}
		</SelectPrimitive.Icon>
	);
}

function SelectValue({ className, ...props }: SelectPrimitive.Value.Props) {
	return (
		<SelectPrimitive.Value
			data-slot="select-value"
			className={
				typeof className === "function"
					? (state) => cn("min-w-0 truncate text-left data-placeholder:text-subtle", className(state))
					: cn("min-w-0 truncate text-left data-placeholder:text-subtle", className)
			}
			{...props}
		/>
	);
}

const SELECT_POPUP =
	"surface-popover z-50 max-h-(--available-height) min-w-(--anchor-width) origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-[6px] border border-menu-line bg-float p-1 text-[12px] leading-4 text-ink shadow-float outline-none transition-[opacity,scale,translate] duration-(--dur-enter) ease-(--ease-out-expo) data-starting-style:opacity-0 data-starting-style:scale-[var(--scale-pop)] data-[side=top]:data-starting-style:translate-y-1 data-[side=bottom]:data-starting-style:-translate-y-1 data-[side=right]:data-starting-style:-translate-x-1 data-[side=inline-end]:data-starting-style:-translate-x-1 data-[side=left]:data-starting-style:translate-x-1 data-[side=inline-start]:data-starting-style:translate-x-1 data-ending-style:opacity-0 data-ending-style:scale-[0.985] data-ending-style:duration-(--dur-exit) data-ending-style:ease-(--ease-exit) data-instant:duration-0 motion-reduce:transition-none";

function SelectContent({
	align = "start",
	alignOffset = 0,
	side = "bottom",
	sideOffset = 4,
	collisionPadding = 8,
	alignItemWithTrigger = false,
	className,
	children,
	...props
}: SelectPrimitive.Popup.Props &
	Pick<SelectPrimitive.Positioner.Props, "align" | "alignOffset" | "side" | "sideOffset" | "collisionPadding" | "alignItemWithTrigger">) {
	const container = usePortalContainer();
	return (
		<SelectPrimitive.Portal container={container}>
			<SelectPrimitive.Positioner
				data-slot="select-positioner"
				className="isolate z-50 outline-none"
				positionMethod="fixed"
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				collisionPadding={collisionPadding}
				alignItemWithTrigger={alignItemWithTrigger}
			>
				<SelectPrimitive.Popup
					data-slot="select-content"
					className={typeof className === "function" ? (state) => cn(SELECT_POPUP, className(state)) : cn(SELECT_POPUP, className)}
					{...props}
				>
					<SelectPrimitive.List data-slot="select-list" className="outline-none">
						{children}
					</SelectPrimitive.List>
				</SelectPrimitive.Popup>
			</SelectPrimitive.Positioner>
		</SelectPrimitive.Portal>
	);
}

const SELECT_ITEM =
	"group/select-item relative flex h-[26px] w-full cursor-default items-center gap-2 rounded-[4px] pr-2.5 pl-2 text-left text-[12px] whitespace-nowrap text-ink transition-colors duration-(--dur-hover) ease-(--ease-standard) outline-none select-none motion-reduce:transition-none data-highlighted:bg-menu-hi data-disabled:pointer-events-none data-disabled:text-ink/40";

function SelectItem({ className, children, ...props }: SelectPrimitive.Item.Props) {
	return (
		<SelectPrimitive.Item
			data-slot="select-item"
			className={typeof className === "function" ? (state) => cn(SELECT_ITEM, className(state)) : cn(SELECT_ITEM, className)}
			{...props}
		>
			<span className="flex w-4 shrink-0 items-center justify-center" aria-hidden="true">
				<SelectPrimitive.ItemIndicator data-slot="select-item-indicator" className="inline-flex items-center justify-center text-ink">
					<Check size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
				</SelectPrimitive.ItemIndicator>
			</span>
			<SelectPrimitive.ItemText data-slot="select-item-text" className="min-w-0 flex-1 truncate">
				{children}
			</SelectPrimitive.ItemText>
		</SelectPrimitive.Item>
	);
}

function SelectGroup({ className, ...props }: SelectPrimitive.Group.Props) {
	return (
		<SelectPrimitive.Group
			data-slot="select-group"
			className={typeof className === "function" ? (state) => cn(className(state)) : cn(className)}
			{...props}
		/>
	);
}

function SelectLabel({ className, ...props }: SelectPrimitive.GroupLabel.Props) {
	const base = "truncate pt-1.5 pr-2 pb-[3px] pl-[30px] text-[11px] leading-[14px] font-semibold whitespace-nowrap text-subtle first:pt-1";
	return (
		<SelectPrimitive.GroupLabel
			data-slot="select-label"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		/>
	);
}

function SelectSeparator({ className, ...props }: SelectPrimitive.Separator.Props) {
	const base = "mx-1.5 my-1 h-px bg-line";
	return (
		<SelectPrimitive.Separator
			data-slot="select-separator"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		/>
	);
}

export {
	Select,
	SelectContent,
	SelectGroup,
	SelectIcon,
	SelectItem,
	SelectLabel,
	SelectSeparator,
	SelectTrigger,
	SelectValue,
	selectTriggerVariants,
};
