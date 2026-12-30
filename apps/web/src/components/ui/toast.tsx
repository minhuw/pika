/**
 * Canonical Pika toast system built on Base UI (`@base-ui/react/toast`, MIT, see SHADCN-LICENSE).
 *
 * Mount ONE single `<AppToastProvider>` at the root of the app (`App.tsx`). It anchors notifications to the safe
 * bottom-left corner (`fixed bottom-9 left-3 z-40`), above any 28 px status bar and clear of bottom-right action
 * buttons. Both `useToast()` (React hook) and `toast` (imperative helper) target that single root provider.
 */
import { Toast as ToastPrimitive } from "@base-ui/react/toast";
import { createContext, type ReactNode, useContext, useLayoutEffect, useMemo, useRef } from "react";
import { usePortalContainer } from "./portal";
import { cn } from "./utils";

const ToastProvider = ToastPrimitive.Provider;
const useToastManager = ToastPrimitive.useToastManager;
const createToastManager = ToastPrimitive.createToastManager;

type ActiveToastManager = ReturnType<typeof ToastPrimitive.useToastManager>;

export interface AppToastData {
	/** Marks Workspace undo notices (`[data-undo-notice]`). */
	undoNotice?: boolean;
	/** Marks Settings feedback notices (`[data-settings-toast]`). */
	settingsToast?: boolean;
	/** Optional action button label (e.g. `"Undo"`). */
	actionLabel?: string;
	/** Optional action button click handler; receives the toast id and active manager. */
	onAction?: (id: string, manager: ActiveToastManager) => void;
	/** Extra data attributes placed on the action button (e.g. `{ "data-undo": "" }`). */
	actionAttrs?: Record<string, string>;
}

export interface ShowToastOptions {
	timeout?: number;
	type?: string;
	onClose?: () => void;
	data?: AppToastData;
}

export interface ToastController {
	show: (title: string, options?: ShowToastOptions) => string;
	update: (id: string, options: { title?: string; type?: string; timeout?: number; data?: AppToastData }) => void;
	dismiss: (id: string) => void;
}

const NOOP_CONTROLLER: ToastController = {
	show: () => "",
	update: () => {},
	dismiss: () => {},
};

let activeController: ToastController = NOOP_CONTROLLER;

/** Imperative toast API routed to the currently mounted root `<AppToastProvider>`. */
const toast: ToastController = {
	show: (title, options) => activeController.show(title, options),
	update: (id, options) => activeController.update(id, options),
	dismiss: (id) => activeController.dismiss(id),
};

const ToastControllerContext = createContext<ToastController>(toast);

/** Access the root toast controller inside React components. */
function useToast(): ToastController {
	return useContext(ToastControllerContext);
}

function ToastViewport({ className, ...props }: ToastPrimitive.Viewport.Props) {
	const container = usePortalContainer();
	return (
		<ToastPrimitive.Portal container={container}>
			<ToastPrimitive.Viewport
				data-slot="toast-viewport"
				className={cn("fixed bottom-9 left-3 z-40 flex w-[360px] max-w-[calc(100vw-24px)] flex-col gap-2 outline-none", className)}
				{...props}
			/>
		</ToastPrimitive.Portal>
	);
}

const TOAST_ROOT =
	"flex items-center gap-3 rounded-md border border-menu-line bg-float px-3 py-2 text-ui text-ink shadow-popover outline-none transition-[opacity,scale,translate] duration-(--dur-panel) ease-(--ease-out-quint) focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph data-starting-style:opacity-0 data-starting-style:translate-y-2 data-starting-style:scale-[0.98] data-ending-style:opacity-0 data-ending-style:translate-y-1 data-ending-style:duration-(--dur-micro) data-ending-style:ease-(--ease-exit) motion-reduce:transition-none";

function Toast({ className, ...props }: ToastPrimitive.Root.Props) {
	return <ToastPrimitive.Root data-slot="toast" className={cn(TOAST_ROOT, className)} {...props} />;
}

function ToastTitle({ className, ...props }: ToastPrimitive.Title.Props) {
	return <ToastPrimitive.Title data-slot="toast-title" className={cn("min-w-0 flex-1 text-ui font-normal", className)} {...props} />;
}

function ToastAction({ className, ...props }: ToastPrimitive.Action.Props) {
	return (
		<ToastPrimitive.Action
			data-slot="toast-action"
			className={cn(
				"h-7 shrink-0 cursor-default rounded-sm px-2 font-medium text-accent outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph",
				className,
			)}
			{...props}
		/>
	);
}

function AppToastViewport() {
	const manager = useToastManager();
	return (
		<ToastViewport>
			{manager.toasts.map((item) => {
				const data = item.data as AppToastData | undefined;
				return (
					<Toast
						key={item.id}
						toast={item}
						{...(data?.undoNotice ? { "data-undo-notice": "" } : {})}
						{...(data?.settingsToast ? { "data-settings-toast": "" } : {})}
					>
						<ToastTitle>{item.title}</ToastTitle>
						{item.type !== "failed" && data?.actionLabel && data.onAction && (
							<ToastAction onClick={() => data.onAction?.(item.id, manager)} {...data.actionAttrs}>
								{data.actionLabel}
							</ToastAction>
						)}
					</Toast>
				);
			})}
		</ToastViewport>
	);
}

function ToastControllerBridge({ children }: { children: ReactNode }) {
	const manager = useToastManager();
	const managerRef = useRef(manager);
	managerRef.current = manager;

	const controller = useMemo<ToastController>(
		() => ({
			show: (title, options) =>
				managerRef.current.add({
					title,
					...(options?.timeout !== undefined ? { timeout: options.timeout } : {}),
					...(options?.type !== undefined ? { type: options.type } : {}),
					...(options?.onClose ? { onClose: options.onClose } : {}),
					...(options?.data ? { data: options.data } : {}),
				}),
			update: (id, options) => {
				managerRef.current.update(id, options);
			},
			dismiss: (id) => {
				managerRef.current.close(id);
			},
		}),
		[],
	);

	useLayoutEffect(() => {
		const previous = activeController;
		activeController = controller;
		return () => {
			if (activeController === controller) activeController = previous;
		};
	}, [controller]);

	return (
		<ToastControllerContext.Provider value={controller}>
			{children}
			<AppToastViewport />
		</ToastControllerContext.Provider>
	);
}

/**
 * Single root toast provider mounted once in `App.tsx` (and in isolated unit tests that render toast emitters
 * outside `AppProviders`). Each instance owns its own Base UI provider state so tests stay isolated.
 */
function AppToastProvider({
	children,
	timeout = 5_000,
	limit = 3,
}: {
	children: ReactNode;
	timeout?: number;
	limit?: number;
}) {
	return (
		<ToastProvider timeout={timeout} limit={limit}>
			<ToastControllerBridge>{children}</ToastControllerBridge>
		</ToastProvider>
	);
}

export {
	AppToastProvider,
	createToastManager,
	Toast,
	toast,
	ToastAction,
	ToastProvider,
	ToastTitle,
	ToastViewport,
	useToast,
	useToastManager,
};
