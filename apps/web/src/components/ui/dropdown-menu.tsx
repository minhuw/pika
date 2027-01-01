/**
 * shadcn/ui's dropdown menu (Base UI flavour, `registry/bases/base/ui/dropdown-menu.tsx`; MIT, see SHADCN-LICENSE),
 * styled with Pika's unified tokens (`docs/specs/DESIGN_SYSTEM.md`, "Keyboard, menus and dialogs"): a raised sheet with a hairline and
 * soft shadow, 28 px rows with a 16 px icon column, full-ink labels, muted right-aligned shortcuts, a neutral tint
 * on the highlighted row, faint ink for a disabled one, and red for a destructive one.
 *
 * `DropdownMenuContent` also takes Base UI's `anchor`, so menus can open imperatively at the pointer (a virtual
 * anchor) or under an element without a `Trigger`.
 */
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { ChevronRight } from "lucide-react";
import type { ComponentProps } from "react";
import { uiIcon } from "../icons";
import { ShortcutKeys } from "../Keycap";
import { usePortalContainer } from "./portal";
import { cn } from "./utils";

function DropdownMenu(props: MenuPrimitive.Root.Props) {
	return <MenuPrimitive.Root data-slot="dropdown-menu" {...props} />;
}

function DropdownMenuTrigger(props: MenuPrimitive.Trigger.Props) {
	return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />;
}

const POPUP =
	"z-50 max-h-(--available-height) max-sm:max-h-[min(var(--available-height,calc(100dvh-4rem)),calc(100dvh-4rem))] min-w-[216px] max-w-[380px] origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-md border border-menu-line bg-float p-1 text-ui text-ink shadow-popover outline-none transition-[opacity,scale,translate] duration-(--dur-enter) ease-(--ease-out-expo) data-starting-style:opacity-0 data-starting-style:scale-[var(--scale-pop)] data-[side=top]:data-starting-style:translate-y-1 data-[side=bottom]:data-starting-style:-translate-y-1 data-[side=right]:data-starting-style:-translate-x-1 data-[side=inline-end]:data-starting-style:-translate-x-1 data-[side=left]:data-starting-style:translate-x-1 data-[side=inline-start]:data-starting-style:translate-x-1 data-ending-style:opacity-0 data-ending-style:scale-[0.985] data-ending-style:duration-(--dur-exit) data-ending-style:ease-(--ease-exit) data-instant:duration-0 motion-reduce:transition-none";

function DropdownMenuContent({
	anchor,
	align = "start",
	alignOffset = 0,
	side = "bottom",
	sideOffset = 2,
	collisionPadding = 4,
	className,
	...props
}: MenuPrimitive.Popup.Props &
	Pick<MenuPrimitive.Positioner.Props, "anchor" | "align" | "alignOffset" | "side" | "sideOffset" | "collisionPadding">) {
	const container = usePortalContainer();
	return (
		<MenuPrimitive.Portal container={container}>
			<MenuPrimitive.Positioner
				className="isolate z-50 outline-none"
				positionMethod="fixed"
				anchor={anchor}
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				collisionPadding={collisionPadding}
			>
				<MenuPrimitive.Popup data-slot="dropdown-menu-content" className={cn(POPUP, className)} {...props} />
			</MenuPrimitive.Positioner>
		</MenuPrimitive.Portal>
	);
}

function DropdownMenuGroup(props: MenuPrimitive.Group.Props) {
	return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
}

/** A group's name, lined up with the labels after the icon column. */
function DropdownMenuLabel({ className, ...props }: MenuPrimitive.GroupLabel.Props) {
	return (
		<MenuPrimitive.GroupLabel
			data-slot="dropdown-menu-label"
			className={cn(
				"truncate pt-1.5 pr-2 pb-[3px] pl-[30px] text-meta font-semibold whitespace-nowrap text-subtle first:pt-1 max-sm:pl-8",
				className,
			)}
			{...props}
		/>
	);
}

const ITEM =
	"group/menu-item flex h-7 max-sm:h-11 w-full cursor-default items-center gap-2 rounded-sm pr-2.5 pl-2 text-left whitespace-nowrap text-ink transition-colors duration-(--dur-hover) ease-(--ease-standard) outline-none select-none motion-reduce:transition-none data-highlighted:bg-menu-hi data-disabled:text-faint data-disabled:data-highlighted:bg-hover data-disabled:data-[variant=destructive]:text-faint data-[variant=destructive]:text-red data-[variant=destructive]:data-highlighted:bg-red-soft";

function DropdownMenuItem({
	className,
	variant = "default",
	...props
}: MenuPrimitive.Item.Props & { variant?: "default" | "destructive" }) {
	return <MenuPrimitive.Item data-slot="dropdown-menu-item" data-variant={variant} className={cn(ITEM, className)} {...props} />;
}

/** The 16 px column before a label: an item's icon, or the check of a chosen one. */
function DropdownMenuIcon({ className, ...props }: ComponentProps<"span">) {
	return (
		<span
			data-slot="dropdown-menu-icon"
			aria-hidden="true"
			className={cn(
				"flex w-4 shrink-0 justify-center text-muted group-data-highlighted/menu-item:text-ink group-data-popup-open/menu-item:text-ink group-data-disabled/menu-item:text-faint group-data-[variant=destructive]/menu-item:text-red",
				className,
			)}
			{...props}
		/>
	);
}

/** Secondary text after the label (a project's path): muted, and the first to be truncated. */
function DropdownMenuHint({ className, ...props }: ComponentProps<"span">) {
	return (
		<span
			data-slot="dropdown-menu-hint"
			className={cn(
				"min-w-0 shrink-[1000] truncate text-ui text-subtle group-data-highlighted/menu-item:text-muted group-data-disabled/menu-item:text-faint",
				className,
			)}
			{...props}
		/>
	);
}

function DropdownMenuShortcut({ className, children, ...props }: ComponentProps<"kbd">) {
	return (
		<kbd
			data-slot="dropdown-menu-shortcut"
			className={cn(
				"ml-auto inline-flex shrink-0 items-center pl-3 font-sans text-meta text-subtle tabular-nums group-data-highlighted/menu-item:text-muted group-data-disabled/menu-item:text-faint max-sm:hidden",
				className,
			)}
			{...props}
		>
			{typeof children === "string" ? <ShortcutKeys chord={children} tone="plain" size="xs" as="span" decorative={false} /> : children}
		</kbd>
	);
}

function DropdownMenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props) {
	return (
		<MenuPrimitive.Separator data-slot="dropdown-menu-separator" className={cn("mx-1.5 my-1 h-px bg-menu-line", className)} {...props} />
	);
}

function DropdownMenuSub(props: MenuPrimitive.SubmenuRoot.Props) {
	return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />;
}

function DropdownMenuSubTrigger({ className, children, ...props }: MenuPrimitive.SubmenuTrigger.Props) {
	return (
		<MenuPrimitive.SubmenuTrigger
			data-slot="dropdown-menu-sub-trigger"
			className={cn(ITEM, "data-popup-open:bg-menu-hi", className)}
			{...props}
		>
			{children}
			<ChevronRight
				{...uiIcon(14)}
				className="ml-auto shrink-0 text-subtle group-data-highlighted/menu-item:text-muted group-data-popup-open/menu-item:text-muted group-data-disabled/menu-item:text-faint"
			/>
		</MenuPrimitive.SubmenuTrigger>
	);
}

/** A submenu beside its item, its first row level with it; it flips to the left at the window's edge. */
function DropdownMenuSubContent({
	align = "start",
	alignOffset = -5,
	side = "inline-end",
	sideOffset = 2,
	...props
}: ComponentProps<typeof DropdownMenuContent>) {
	return (
		<DropdownMenuContent
			data-slot="dropdown-menu-sub-content"
			align={align}
			alignOffset={alignOffset}
			side={side}
			sideOffset={sideOffset}
			{...props}
		/>
	);
}

export {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
};
