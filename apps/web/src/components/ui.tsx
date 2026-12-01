/**
 * Minimal Pika-specific UI compositions built on top of `components/ui-shadcn/` (shadcn/ui Base UI flavour).
 */
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Icon, type IconName } from "./icons";
import { Badge } from "./ui-shadcn/badge";
import { Button, buttonVariants } from "./ui-shadcn/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui-shadcn/collapsible";
import { Dialog as ShadcnDialog, DialogContent, DialogFooter, DialogTitle } from "./ui-shadcn/dialog";
import { Skeleton } from "./ui-shadcn/skeleton";
import { Switch } from "./ui-shadcn/switch";
import { ToggleGroup, ToggleGroupItem } from "./ui-shadcn/toggle-group";
import { cn } from "./ui-shadcn/utils";

export { Skeleton, Switch };
export { cn as cx } from "./ui-shadcn/utils";

export type Tone = "neutral" | "accent" | "red" | "green" | "yellow" | "blue";

export function Pill({ children, tone = "neutral", title, className }: { children: ReactNode; tone?: Tone; title?: string; className?: string }) {
	return (
		<Badge variant={tone} title={title} className={className}>
			{children}
		</Badge>
	);
}

/** Callouts are semantic notices: tinted panels with subtle matching borders and status icons. */
const CALLOUT_TONES: Record<Exclude<Tone, "accent">, { box: string; icon: IconName; iconTone: string; titleTone?: string }> = {
	neutral: { box: "border border-line bg-soft", icon: "info", iconTone: "text-muted" },
	red: { box: "border border-red/25 bg-red-soft", icon: "alert", iconTone: "text-red", titleTone: "text-red" },
	green: { box: "border border-green/25 bg-green-soft", icon: "check", iconTone: "text-green", titleTone: "text-green" },
	yellow: { box: "border border-yellow/30 bg-yellow-soft/60", icon: "alert", iconTone: "text-yellow", titleTone: "text-yellow" },
	blue: { box: "border border-blue/25 bg-blue-soft", icon: "info", iconTone: "text-blue", titleTone: "text-blue" },
};

export function Callout({
	tone = "neutral",
	icon,
	title,
	children,
}: {
	tone?: Exclude<Tone, "accent">;
	icon?: IconName;
	title?: ReactNode;
	children?: ReactNode;
}) {
	const style = CALLOUT_TONES[tone];
	return (
		<div
			role={tone === "red" ? "alert" : "note"}
			className={cn("flex gap-3 rounded-md px-4 py-3", style.box)}
			data-callout={tone}
		>
			<Icon name={icon ?? style.icon} className={cn("mt-0.5 shrink-0", style.iconTone)} />
			<div className="min-w-0 flex-1">
				{title && <div className={cn("font-medium", style.titleTone)}>{title}</div>}
				{children && <div className={cn(title ? "mt-1" : undefined, "min-w-0")}>{children}</div>}
			</div>
		</div>
	);
}

/** Collapsible disclosure block built on `ui-shadcn/collapsible` with a rotating chevron. */
export function Toggle({
	label,
	children,
	defaultOpen = false,
	open: controlledOpen,
	onOpenChange,
	className,
	labelClassName,
}: {
	label: ReactNode;
	children: ReactNode;
	defaultOpen?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	className?: string;
	labelClassName?: string;
}) {
	const [localOpen, setLocalOpen] = useState(defaultOpen);
	const open = controlledOpen ?? localOpen;
	const handleOpenChange = (value: boolean) => {
		if (controlledOpen === undefined) setLocalOpen(value);
		onOpenChange?.(value);
	};
	return (
		<Collapsible open={open} onOpenChange={handleOpenChange} className={className}>
			<CollapsibleTrigger
				className={cn(
					"-mx-1 flex max-w-full items-center gap-1.5 rounded-sm px-1 text-left hover:bg-hover",
					labelClassName,
				)}
			>
				<svg
					width="12"
					height="12"
					viewBox="0 0 16 16"
					fill="none"
					stroke="currentColor"
					strokeWidth={1.4}
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
					className={cn("shrink-0 text-muted transition-transform duration-150", open && "rotate-90")}
				>
					<path d="M6 4.25 9.75 8 6 11.75" />
				</svg>
				<span className="min-w-0 truncate">{label}</span>
			</CollapsibleTrigger>
			<CollapsiblePanel className="mt-1 pl-[18px]">{children}</CollapsiblePanel>
		</Collapsible>
	);
}

export function SkeletonLines({ lines = 3 }: { lines?: number }) {
	return (
		<div className="space-y-2.5" aria-busy="true" aria-label="Loading">
			{Array.from({ length: lines }, (_, i) => (
				<Skeleton key={i} className={cn("h-4", i === lines - 1 ? "w-2/3" : "w-full")} />
			))}
		</div>
	);
}

export interface Property {
	icon: IconName;
	label: string;
	value: ReactNode;
}

/** Database properties: icon, muted label, value. */
export function Properties({ items }: { items: Property[] }) {
	return (
		<dl className="my-4 grid grid-cols-[minmax(120px,160px)_1fr] gap-y-0.5 text-[13.5px]">
			{items.map((item) => (
				<div key={item.label} className="contents">
					<dt className="flex h-[34px] items-center gap-2 rounded-sm px-1.5 text-muted">
						<Icon name={item.icon} className="shrink-0" />
						<span className="truncate">{item.label}</span>
					</dt>
					<dd className="flex min-h-[34px] min-w-0 flex-wrap items-center gap-1.5 rounded-sm px-2 hover:bg-hover">
						{item.value}
					</dd>
				</div>
			))}
		</dl>
	);
}

/** Every top-level page's column, so page titles start at the same x on every page. */
export const PAGE_COLUMN = "mx-auto w-full max-w-[1240px] px-8 max-sm:px-4";

/** A top-level page: the shared column and top padding; `className` adds the bottom padding. */
export function Page({ children, className }: { children: ReactNode; className?: string }) {
	return <div className={cn(PAGE_COLUMN, "pt-8", className)}>{children}</div>;
}

/** The page's title; `badges` (status pills) follow its last word inline, at the cap height. */
export function PageTitle({ children, badges }: { children: ReactNode; badges?: ReactNode }) {
	const title = "font-semibold tracking-[-0.02em]";
	if (!badges) return <h1 className={cn("text-[24px] leading-[1.2] break-words text-balance", title)}>{children}</h1>;
	// No wrap between the title's last word and the badges, so they move to the next line together.
	return (
		<div className="text-[24px] leading-[1.2] break-words whitespace-nowrap">
			<h1 className={cn("inline whitespace-normal", title)}>{children}</h1>
			<span className="ml-3 inline-flex gap-1.5 align-[4px] text-[12px] leading-5" data-title-badges="">
				{badges}
			</span>
		</div>
	);
}

export function EmptyState({ title, visual, children }: { title: string; visual?: ReactNode; children?: ReactNode }) {
	return (
		<div className="py-16 text-center" data-state="empty">
			{visual && <div className="mb-4 flex justify-center">{visual}</div>}
			<div className="text-[14.5px] font-medium">{title}</div>
			{children && <div className="mt-1 text-[13.5px] text-muted">{children}</div>}
		</div>
	);
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
	const message = error instanceof Error ? error.message : String(error);
	return (
		<div className="py-6" data-state="error">
			<Callout tone="red" title="Something went wrong">
				<div className="text-[13.5px]">{message}</div>
				{onRetry && (
					<Button type="button" variant="outline" size="sm" onClick={onRetry} className="mt-2 h-auto px-2.5 py-0.5 text-[12.5px]">
						Try again
					</Button>
				)}
			</Callout>
		</div>
	);
}

/**
 * Recessed segmented switch built on `ui-shadcn/toggle-group`.
 */
export function Segmented<T extends string>({
	label,
	value,
	options,
	onChange,
	size = "md",
	fullWidth = false,
}: {
	label: string;
	value: T;
	options: readonly (readonly [T, string])[];
	onChange: (value: T) => void;
	size?: "sm" | "md";
	fullWidth?: boolean;
}) {
	return (
		<ToggleGroup<T>
			aria-label={label}
			value={[value]}
			size={size}
			fullWidth={fullWidth}
			onValueChange={(next) => {
				const chosen = next[0];
				if (chosen !== undefined && chosen !== value) onChange(chosen);
			}}
		>
			{options.map(([key, text]) => (
				<ToggleGroupItem key={key} value={key} size={size} fullWidth={fullWidth}>
					{text}
				</ToggleGroupItem>
			))}
		</ToggleGroup>
	);
}

/**
 * Button class map derived from `ui-shadcn/button` (`buttonVariants`), for anchors and compact form buttons.
 * `ui-button` allows `[data-workspace]` to tighten height from 32px to 28px.
 */
export const BUTTON = {
	primary: cn("ui-button", buttonVariants({ variant: "default", size: "md" })),
	secondary: cn("ui-button", buttonVariants({ variant: "outline", size: "md" })),
	danger: cn("ui-button", buttonVariants({ variant: "destructive", size: "md" })),
	quiet: cn("ui-button", buttonVariants({ variant: "ghost", size: "md" })),
};

const DIALOG_FOCUSABLE =
	'button:not(:disabled), [href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * Modal dialog built on `ui-shadcn/dialog`: traps focus inside, portals into `PortalContainer`, and cancels on Escape
 * or backdrop press unless `locked`.
 */
export function Dialog({
	title,
	children,
	onCancel,
	label,
	locked = false,
	initialFocus,
}: {
	title: string;
	children: ReactNode;
	onCancel: () => void;
	/** `data-dialog` value, for tests and e2e. */
	label?: string;
	/** An action that closing would not stop is in flight: Escape and the backdrop do nothing. */
	locked?: boolean;
	/** Element to focus on open; defaults to keeping caller-focused child or focusing first tabbable control. */
	initialFocus?: RefObject<HTMLElement | null>;
}) {
	const titleId = useId();
	const popupRef = useRef<HTMLDivElement | null>(null);
	const cancel = useRef(onCancel);
	cancel.current = locked ? () => {} : onCancel;

	const resolveInitialFocus = () => {
		const popup = popupRef.current;
		if (!popup) return null;
		if (initialFocus?.current) return initialFocus.current;
		if (document.activeElement instanceof HTMLElement && popup.contains(document.activeElement)) {
			return document.activeElement;
		}
		return popup.querySelector<HTMLElement>("[autofocus]") ?? popup.querySelector<HTMLElement>(DIALOG_FOCUSABLE) ?? popup;
	};

	const setPopup = (node: HTMLDivElement | null) => {
		popupRef.current = node;
		if (!node) return;
		queueMicrotask(() => {
			if (!node.isConnected) return;
			resolveInitialFocus()?.focus();
		});
	};

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			event.preventDefault();
			cancel.current();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	return (
		<ShadcnDialog
			open
			modal
			disablePointerDismissal={locked}
			onOpenChange={(open) => {
				if (!open && !locked) cancel.current();
			}}
		>
			<DialogContent
				ref={setPopup}
				role="dialog"
				aria-labelledby={titleId}
				data-dialog={label}
				initialFocus={() => resolveInitialFocus() ?? true}
				onBackdropClick={() => {
					if (!locked) cancel.current();
				}}
			>
				<DialogTitle id={titleId}>{title}</DialogTitle>
				{children}
			</DialogContent>
		</ShadcnDialog>
	);
}

/**
 * Modal confirmation dialog built on `Dialog` and `ui-shadcn/button`: Cancel receives initial focus; `busy` disables
 * confirmation; `locked` also disables Cancel, Escape, and dismissal while the confirmed action runs.
 */
export function ConfirmDialog({
	title,
	children,
	confirmLabel,
	busy = false,
	locked = false,
	label,
	onConfirm,
	onCancel,
}: {
	title: string;
	children: ReactNode;
	confirmLabel: string;
	busy?: boolean;
	locked?: boolean;
	label?: string;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const cancelRef = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		cancelRef.current?.focus();
	}, []);
	return (
		<Dialog title={title} onCancel={onCancel} locked={locked} label={label} initialFocus={cancelRef}>
			<div className="mt-2 text-[13.5px] text-muted">{children}</div>
			<DialogFooter>
				<Button ref={cancelRef} type="button" variant="outline" size="md" onClick={onCancel} disabled={locked} className="ui-button">
					Cancel
				</Button>
				<Button type="button" variant="destructive" size="md" onClick={onConfirm} disabled={busy || locked} className="ui-button">
					{confirmLabel}
				</Button>
			</DialogFooter>
		</Dialog>
	);
}
