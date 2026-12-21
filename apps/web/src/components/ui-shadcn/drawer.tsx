/**
 * shadcn/ui's drawer (Base UI flavour, `registry/bases/base/ui/drawer.tsx`; MIT, see SHADCN-LICENSE), styled with
 * Pika's Graphite Flat Compact tokens: edge-docked sheet (`right`, `left`, or `bottom`) with single 1 px hairline and
 * ambient float shadow. Supports both modal backdrops and non-blocking side inspector drawers (`modal={false}` +
 * `showBackdrop={false}`) while keeping Base UI's Escape dismissal and `role="dialog"` accessibility intact.
 */
import { Drawer as DrawerPrimitive } from "@base-ui/react/drawer";
import { usePortalContainer } from "./portal";
import { cn } from "./utils";

export type DrawerSide = "right" | "left" | "bottom";

function Drawer<Payload = unknown>({ swipeDirection = "right", ...props }: DrawerPrimitive.Root.Props<Payload>) {
	return <DrawerPrimitive.Root swipeDirection={swipeDirection} {...props} />;
}

function DrawerTrigger<Payload = unknown>({ className, ...props }: DrawerPrimitive.Trigger.Props<Payload>) {
	return (
		<DrawerPrimitive.Trigger
			data-slot="drawer-trigger"
			className={typeof className === "function" ? (state) => cn(className(state)) : cn(className)}
			{...props}
		/>
	);
}

export const DRAWER_BACKDROP =
	"fixed inset-0 isolate z-40 bg-black/30 transition-[opacity] duration-(--dur-dialog-in) ease-(--ease-out-quint) data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-dialog-out) data-ending-style:ease-(--ease-exit) motion-reduce:transition-none dark:bg-black/50";

function DrawerBackdrop({ className, ...props }: DrawerPrimitive.Backdrop.Props) {
	return (
		<DrawerPrimitive.Backdrop
			data-slot="drawer-backdrop"
			className={typeof className === "function" ? (state) => cn(DRAWER_BACKDROP, className(state)) : cn(DRAWER_BACKDROP, className)}
			{...props}
		/>
	);
}

const DRAWER_VIEWPORT_BASE = "pointer-events-none fixed inset-0 isolate z-40 flex";

const DRAWER_VIEWPORT_SIDE: Record<DrawerSide, string> = {
	right: "items-stretch justify-end",
	left: "items-stretch justify-start",
	bottom: "items-end justify-center",
};

const DRAWER_POPUP_BASE =
	"pointer-events-auto flex flex-col bg-page text-ink shadow-float outline-none transition-[transform,opacity] duration-(--dur-panel) ease-(--ease-out-quint) data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-dialog-out) data-ending-style:ease-(--ease-exit) motion-reduce:transition-none";

const DRAWER_POPUP_SIDE: Record<DrawerSide, string> = {
	right: "h-full w-[min(480px,100vw)] border-l border-line-strong data-starting-style:translate-x-4 data-ending-style:translate-x-4",
	left: "h-full w-[min(480px,100vw)] border-r border-line-strong data-starting-style:-translate-x-4 data-ending-style:-translate-x-4",
	bottom:
		"max-h-[85vh] w-full rounded-t-[12px] border-t border-line-strong data-starting-style:translate-y-4 data-ending-style:translate-y-4",
};

function DrawerContent({
	side = "right",
	showBackdrop = true,
	backdropClassName,
	viewportClassName,
	forceBackdrop = false,
	keepMounted,
	onBackdropClick,
	className,
	children,
	...props
}: DrawerPrimitive.Popup.Props & {
	side?: DrawerSide;
	showBackdrop?: boolean;
	backdropClassName?: string;
	viewportClassName?: string;
	forceBackdrop?: boolean;
	keepMounted?: boolean;
	onBackdropClick?: () => void;
}) {
	const container = usePortalContainer();
	const popupBase = cn(DRAWER_POPUP_BASE, DRAWER_POPUP_SIDE[side]);
	return (
		<DrawerPrimitive.Portal container={container} keepMounted={keepMounted}>
			{showBackdrop && <DrawerBackdrop forceRender={forceBackdrop} onClick={onBackdropClick} className={backdropClassName} />}
			<DrawerPrimitive.Viewport
				data-slot="drawer-viewport"
				data-side={side}
				className={cn(DRAWER_VIEWPORT_BASE, DRAWER_VIEWPORT_SIDE[side], viewportClassName)}
			>
				<DrawerPrimitive.Popup
					data-slot="drawer-content"
					data-side={side}
					className={typeof className === "function" ? (state) => cn(popupBase, className(state)) : cn(popupBase, className)}
					{...props}
				>
					<DrawerPrimitive.Content data-slot="drawer-inner" className="contents">
						{children}
					</DrawerPrimitive.Content>
				</DrawerPrimitive.Popup>
			</DrawerPrimitive.Viewport>
		</DrawerPrimitive.Portal>
	);
}

function DrawerTitle({ className, ...props }: DrawerPrimitive.Title.Props) {
	const base = "text-[14px] font-semibold tracking-[-0.01em] text-ink break-words";
	return (
		<DrawerPrimitive.Title
			data-slot="drawer-title"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		/>
	);
}

function DrawerDescription({ className, ...props }: DrawerPrimitive.Description.Props) {
	const base = "text-[13px] text-muted";
	return (
		<DrawerPrimitive.Description
			data-slot="drawer-description"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		/>
	);
}

function DrawerClose({ className, ...props }: DrawerPrimitive.Close.Props) {
	return (
		<DrawerPrimitive.Close
			data-slot="drawer-close"
			className={typeof className === "function" ? (state) => cn(className(state)) : cn(className)}
			{...props}
		/>
	);
}

export { Drawer, DrawerBackdrop, DrawerClose, DrawerContent, DrawerDescription, DrawerTitle, DrawerTrigger };
