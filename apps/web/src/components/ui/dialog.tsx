/**
 * shadcn/ui's dialog (Base UI flavour, `registry/bases/base/ui/dialog.tsx`; MIT, see SHADCN-LICENSE), styled with
 * Pika's unified tokens: a raised sheet with the strong hairline, a 12 px radius and the float shadow, over a dim
 * backdrop. Base UI traps focus inside, closes on Escape or a press on the backdrop, and names the dialog by its
 * title and description. The popup sets `aria-modal`, so workspace shortcuts stand still while one is open.
 */
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { ComponentProps } from "react";
import { usePortalContainer } from "./portal";
import { cn } from "./utils";

function Dialog(props: DialogPrimitive.Root.Props) {
	return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogClose(props: DialogPrimitive.Close.Props) {
	return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

export const DIALOG_BACKDROP =
	"fixed inset-0 isolate z-50 bg-black/30 transition-[opacity] duration-(--dur-dialog-in) ease-(--ease-out-quint) data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-dialog-out) data-ending-style:ease-(--ease-exit) motion-reduce:transition-none dark:bg-black/50";

export const DIALOG_SHEET =
	"fixed top-1/2 left-1/2 z-50 w-[calc(100%-48px)] max-w-[440px] -translate-x-1/2 -translate-y-1/2 rounded-md border border-menu-line bg-float px-5 py-4 text-ink shadow-popover outline-none transition-[opacity,scale,transform] duration-(--dur-dialog-in) ease-(--ease-out-quint) data-starting-style:opacity-0 data-starting-style:scale-[0.975] data-starting-style:[transform:translateY(4px)] data-ending-style:opacity-0 data-ending-style:scale-[0.985] data-ending-style:[transform:translateY(2px)] data-ending-style:duration-(--dur-dialog-out) data-ending-style:ease-(--ease-exit) motion-reduce:transition-none";

function DialogContent({
	className,
	backdropClassName,
	forceBackdrop = false,
	children,
	onBackdropClick,
	"aria-modal": ariaModal,
	...props
}: DialogPrimitive.Popup.Props & {
	backdropClassName?: string;
	forceBackdrop?: boolean;
	onBackdropClick?: () => void;
}) {
	const container = usePortalContainer();
	return (
		<DialogPrimitive.Portal container={container}>
			<DialogPrimitive.Backdrop
				data-slot="dialog-overlay"
				forceRender={forceBackdrop}
				onClick={onBackdropClick}
				className={cn(DIALOG_BACKDROP, backdropClassName)}
			/>
			<DialogPrimitive.Popup
				data-slot="dialog-content"
				aria-modal={(ariaModal as unknown) === false ? undefined : (ariaModal ?? "true")}
				className={cn(DIALOG_SHEET, className)}
				{...props}
			>
				{children}
			</DialogPrimitive.Popup>
		</DialogPrimitive.Portal>
	);
}

function DialogFooter({ className, ...props }: ComponentProps<"div">) {
	return <div data-slot="dialog-footer" className={cn("mt-5 flex justify-end gap-2", className)} {...props} />;
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
	return <DialogPrimitive.Title data-slot="dialog-title" className={cn("text-section font-semibold break-words", className)} {...props} />;
}

function DialogDescription({ className, ...props }: DialogPrimitive.Description.Props) {
	return <DialogPrimitive.Description data-slot="dialog-description" className={cn("mt-1 text-ui text-muted", className)} {...props} />;
}

export { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle };
