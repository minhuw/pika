/**
 * shadcn/ui's toast (Base UI flavour, `registry/bases/base/ui/toast.tsx`; MIT, see SHADCN-LICENSE), styled with
 * Pika's unified tokens: one raised notice at the bottom left, above the status bar, with its action in the accent.
 * Base UI holds its timer while the pointer or focus is on it, announces it politely, and lets F6 reach it.
 */
import { Toast as ToastPrimitive } from "@base-ui/react/toast";
import { usePortalContainer } from "./portal";
import { cn } from "./utils";

const ToastProvider = ToastPrimitive.Provider;
const useToastManager = ToastPrimitive.useToastManager;

function ToastViewport({ className, ...props }: ToastPrimitive.Viewport.Props) {
	const container = usePortalContainer();
	return (
		<ToastPrimitive.Portal container={container}>
			<ToastPrimitive.Viewport data-slot="toast-viewport" className={cn("fixed bottom-9 left-3 z-40 w-[360px] max-w-[calc(100vw-24px)] outline-none", className)} {...props} />
		</ToastPrimitive.Portal>
	);
}

const TOAST_ROOT =
	"flex items-center gap-3 rounded-[6px] border border-menu-line bg-float px-3 py-2 text-[13px] text-ink shadow-float outline-none transition-[opacity,scale,translate] duration-(--dur-panel) ease-(--ease-out-quint) focus-visible:outline-2 focus-visible:outline-accent data-starting-style:opacity-0 data-starting-style:translate-y-2 data-starting-style:scale-[0.98] data-ending-style:opacity-0 data-ending-style:translate-y-1 data-ending-style:duration-(--dur-micro) data-ending-style:ease-(--ease-exit) motion-reduce:transition-none";

function Toast({ className, ...props }: ToastPrimitive.Root.Props) {
	return <ToastPrimitive.Root data-slot="toast" className={cn(TOAST_ROOT, className)} {...props} />;
}

function ToastTitle({ className, ...props }: ToastPrimitive.Title.Props) {
	return <ToastPrimitive.Title data-slot="toast-title" className={cn("min-w-0 flex-1 text-[13px] font-normal", className)} {...props} />;
}

function ToastAction({ className, ...props }: ToastPrimitive.Action.Props) {
	return (
		<ToastPrimitive.Action
			data-slot="toast-action"
			className={cn("h-6 shrink-0 cursor-default rounded-[4px] px-2 font-medium text-accent outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent", className)}
			{...props}
		/>
	);
}

export { Toast, ToastAction, ToastProvider, ToastTitle, ToastViewport, useToastManager };
