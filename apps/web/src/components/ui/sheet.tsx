/**
 * Modal sheet primitives built on Base UI Dialog (`@base-ui/react/dialog`, MIT, see SHADCN-LICENSE):
 * edge-docked overlay panels for narrow surfaces (phone Notes sheet, Messenger or room drawers) and a
 * fullscreen fallback (Slides present mode). Base UI traps focus inside, closes on Escape and on a
 * backdrop press, and returns focus to the trigger; the popup carries `aria-modal`, so workspace
 * shortcuts stand still while a sheet is open.
 */
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { ComponentProps, ReactNode, RefObject } from "react";
import { usePortalContainer } from "./portal";
import { cn } from "./utils";

export type SheetSide = "right" | "bottom" | "fullscreen";

function Sheet(props: DialogPrimitive.Root.Props) {
	return <DialogPrimitive.Root data-slot="sheet" modal {...props} />;
}

function SheetTrigger(props: DialogPrimitive.Trigger.Props) {
	return <DialogPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose(props: DialogPrimitive.Close.Props) {
	return <DialogPrimitive.Close data-slot="sheet-close" {...props} />;
}

export const SHEET_BACKDROP =
	"fixed inset-0 isolate z-50 bg-black/30 transition-[opacity] duration-(--dur-dialog-in) ease-(--ease-out-quint) data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-dialog-out) data-ending-style:ease-(--ease-exit) motion-reduce:transition-none dark:bg-black/50";

const SHEET_SIDE: Record<SheetSide, string> = {
	right:
		"top-0 right-0 h-full w-[min(480px,100vw)] border-l border-line-strong data-starting-style:translate-x-4 data-ending-style:translate-x-4",
	bottom:
		"right-0 bottom-0 left-0 max-h-[85vh] w-full rounded-t-md border-t border-line-strong data-starting-style:translate-y-4 data-ending-style:translate-y-4",
	fullscreen: "inset-0 h-full w-full border-0",
};

const SHEET_POPUP_BASE =
	"fixed z-50 flex flex-col bg-page text-ink shadow-float outline-none transition-[transform,opacity] duration-(--dur-panel) ease-(--ease-out-quint) data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-dialog-out) data-ending-style:ease-(--ease-exit) motion-reduce:transition-none dark:bg-[#1c1c1a]";

export interface SheetContentProps extends DialogPrimitive.Popup.Props {
	side?: SheetSide;
	showBackdrop?: boolean;
	backdropClassName?: string;
	forceBackdrop?: boolean;
	onBackdropClick?: () => void;
	/** Keep the portal mounted while closed (for externally controlled drawers). */
	keepMounted?: boolean;
	/** Parent element for the portal; defaults to the app portal container. */
	container?: HTMLElement | ShadowRoot | RefObject<HTMLElement | ShadowRoot | null> | null;
	children?: ReactNode;
}

function SheetContent({
	side = "right",
	showBackdrop = true,
	backdropClassName,
	forceBackdrop = false,
	onBackdropClick,
	keepMounted = false,
	container: portalContainer,
	className,
	children,
	...props
}: SheetContentProps) {
	const defaultContainer = usePortalContainer();
	const container = portalContainer ?? defaultContainer;
	return (
		<DialogPrimitive.Portal container={container} keepMounted={keepMounted}>
			{showBackdrop ? (
				<DialogPrimitive.Backdrop
					data-slot="sheet-backdrop"
					forceRender={forceBackdrop}
					onClick={onBackdropClick}
					className={cn(SHEET_BACKDROP, backdropClassName)}
				/>
			) : null}
			<DialogPrimitive.Popup
				data-slot="sheet-content"
				data-side={side}
				aria-modal="true"
				className={cn(SHEET_POPUP_BASE, SHEET_SIDE[side], className)}
				{...props}
			>
				{children}
			</DialogPrimitive.Popup>
		</DialogPrimitive.Portal>
	);
}

function SheetTitle({ className, ...props }: DialogPrimitive.Title.Props) {
	return <DialogPrimitive.Title data-slot="sheet-title" className={cn("text-section font-semibold break-words", className)} {...props} />;
}

function SheetDescription({ className, ...props }: DialogPrimitive.Description.Props) {
	return <DialogPrimitive.Description data-slot="sheet-description" className={cn("mt-1 text-ui text-muted", className)} {...props} />;
}

function SheetHeader({ className, ...props }: ComponentProps<"div">) {
	return (
		<div data-slot="sheet-header" className={cn("flex shrink-0 items-center justify-between gap-2 px-4 pt-3 pb-2", className)} {...props} />
	);
}

function SheetFooter({ className, ...props }: ComponentProps<"div">) {
	return <div data-slot="sheet-footer" className={cn("flex shrink-0 justify-end gap-2 px-4 pt-3 pb-4", className)} {...props} />;
}

export { Sheet, SheetClose, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger };
