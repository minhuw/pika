import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Icon, type IconName } from "./icons";
import { usePortalContainer } from "./ui-shadcn/portal";
import { Switch } from "./ui-shadcn/switch";

export { Switch };

export function cx(...parts: (string | false | null | undefined)[]): string {
	return parts.filter(Boolean).join(" ");
}

export type Tone = "neutral" | "accent" | "red" | "green" | "yellow" | "blue";

/**
 * Semantic status & metadata pills: soft tinted grounds with high-contrast >=4.5:1 semantic ink.
 */
const PILL_TONES: Record<Tone, string> = {
	neutral: "bg-soft text-muted",
	accent: "bg-accent-soft text-accent",
	red: "bg-red-soft text-red",
	green: "bg-green-soft text-green",
	yellow: "bg-yellow-soft text-yellow",
	blue: "bg-blue-soft text-blue",
};

export function Pill({ children, tone = "neutral", title, className }: { children: ReactNode; tone?: Tone; title?: string; className?: string }) {
	return (
		<span
			title={title}
			className={cx(
				"inline-flex max-w-full items-center gap-1 truncate rounded-sm px-1.5 text-[11.5px] leading-[18px] font-medium whitespace-nowrap",
				PILL_TONES[tone],
				className,
			)}
		>
			{children}
		</span>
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
			className={cx("flex gap-3 rounded-md px-4 py-3", style.box)}
			data-callout={tone}
		>
			<Icon name={icon ?? style.icon} className={cx("mt-0.5 shrink-0", style.iconTone)} />
			<div className="min-w-0 flex-1">
				{title && <div className={cx("font-medium", style.titleTone)}>{title}</div>}
				{children && <div className={cx(title ? "mt-1" : undefined, "min-w-0")}>{children}</div>}
			</div>
		</div>
	);
}

/** Collapsible disclosure block with a crisp 1.4px-stroke rotating SVG chevron. */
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
	const setOpen = (value: boolean) => {
		if (controlledOpen === undefined) setLocalOpen(value);
		onOpenChange?.(value);
	};
	return (
		<div className={className}>
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
				className={cx(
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
					className={cx("shrink-0 text-muted transition-transform duration-150", open && "rotate-90")}
				>
					<path d="M6 4.25 9.75 8 6 11.75" />
				</svg>
				<span className="min-w-0 truncate">{label}</span>
			</button>
			{open && <div className="mt-1 pl-[18px]">{children}</div>}
		</div>
	);
}

export function Skeleton({ className }: { className?: string }) {
	return <div className={cx("skeleton", className)} aria-hidden="true" />;
}

export function SkeletonLines({ lines = 3 }: { lines?: number }) {
	return (
		<div className="space-y-2.5" aria-busy="true" aria-label="Loading">
			{Array.from({ length: lines }, (_, i) => (
				<Skeleton key={i} className={cx("h-4", i === lines - 1 ? "w-2/3" : "w-full")} />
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
	return <div className={cx(PAGE_COLUMN, "pt-8", className)}>{children}</div>;
}

/** The page's title; `badges` (status pills) follow its last word inline, at the cap height. */
export function PageTitle({ children, badges }: { children: ReactNode; badges?: ReactNode }) {
	const title = "font-semibold tracking-[-0.02em]";
	if (!badges) return <h1 className={cx("text-[24px] leading-[1.2] break-words text-balance", title)}>{children}</h1>;
	// No wrap between the title's last word and the badges, so they move to the next line together.
	return (
		<div className="text-[24px] leading-[1.2] break-words whitespace-nowrap">
			<h1 className={cx("inline whitespace-normal", title)}>{children}</h1>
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
					<button
						type="button"
						onClick={onRetry}
						className="mt-2 rounded-sm border border-line-strong bg-raised px-2.5 py-0.5 text-[12.5px] font-medium text-ink hover:bg-hover"
					>
						Try again
					</button>
				)}
			</Callout>
		</div>
	);
}

/**
 * Recessed segmented switch (`bg-soft` track with an elevated `bg-raised` active segment). Each segment is a toggle
 * button with `aria-pressed`, inside a labelled group.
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
		<div
			role="group"
			aria-label={label}
			className={cx(
				fullWidth ? "flex w-full" : "inline-flex",
				"shrink-0 items-stretch gap-0.5 rounded-[5px] border border-line bg-soft p-0.5",
				size === "sm" ? "h-7" : "h-8",
			)}
		>
			{options.map(([key, text]) => {
				const active = value === key;
				return (
					<button
						key={key}
						type="button"
						aria-pressed={active}
						onClick={() => onChange(key)}
						className={cx(
							"inline-flex items-center justify-center rounded-[4px] font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent",
							fullWidth && "min-w-0 flex-1",
							size === "sm" ? "px-2.5 text-[12.5px]" : "px-3 text-[13px]",
							active ? "bg-raised text-ink shadow-xs" : "text-muted hover:text-ink",
						)}
					>
						{text}
					</button>
				);
			})}
		</div>
	);
}

const BUTTON_BASE =
	"inline-flex h-8 items-center gap-1.5 rounded-sm px-3 text-[13px] font-medium whitespace-nowrap transition-colors duration-150 disabled:cursor-default disabled:opacity-50";

/**
 * Tactile desktop controls: accent for primary actions, raised strong-hairline for secondary actions, red-glyph for
 * destructive actions, and quiet hover-only controls. `ui-button*` hooks allow `[data-deck]` to tighten height to 28px.
 */
export const BUTTON = {
	primary: `ui-button ui-button-primary ${BUTTON_BASE} bg-accent text-on-accent hover:bg-accent/90`,
	secondary: `ui-button ui-button-secondary ${BUTTON_BASE} border border-line-strong bg-raised text-ink hover:bg-hover`,
	danger: `ui-button ui-button-danger ${BUTTON_BASE} bg-red-glyph text-on-red hover:opacity-90`,
	quiet: `ui-button ui-button-quiet ${BUTTON_BASE} text-muted hover:bg-hover hover:text-ink`,
};

/**
 * Modal dialog built on Base UI Dialog (`@base-ui/react/dialog`): traps focus inside, portals into `PortalContainer`,
 * frames a raised 8px sheet in `border-line-strong` with `--shadow-float`, and cancels on Escape or backdrop press
 * unless `locked`.
 */
const DIALOG_FOCUSABLE =
	'button:not(:disabled), [href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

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
	const container = usePortalContainer();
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
		<DialogPrimitive.Root
			open
			modal
			disablePointerDismissal={locked}
			onOpenChange={(open) => {
				if (!open && !locked) cancel.current();
			}}
		>
			<DialogPrimitive.Portal container={container}>
				<DialogPrimitive.Backdrop data-slot="dialog-overlay" className="fixed inset-0 isolate z-50 bg-black/30 dark:bg-black/50" />
				<div
					className="fixed inset-0 z-50 flex items-center justify-center px-6"
					onClick={(event) => {
						if (event.target === event.currentTarget && !locked) cancel.current();
					}}
				>
					<DialogPrimitive.Popup
						ref={setPopup}
						data-slot="dialog-content"
						role="dialog"
						aria-modal="true"
						aria-labelledby={titleId}
						data-dialog={label}
						initialFocus={() => resolveInitialFocus() ?? true}
						onClick={(event) => event.stopPropagation()}
						className="w-full max-w-[440px] rounded-lg border border-line-strong bg-raised px-5 py-4 text-ink shadow-float outline-none"
					>
						<DialogPrimitive.Title id={titleId} className="text-[15px] font-semibold break-words">
							{title}
						</DialogPrimitive.Title>
						{children}
					</DialogPrimitive.Popup>
				</div>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}

/**
 * Modal confirmation dialog: Cancel receives initial focus; `busy` disables confirmation; `locked` also disables
 * Cancel, Escape, and dismissal while the confirmed action runs.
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
			<div className="mt-5 flex justify-end gap-2">
				<button ref={cancelRef} type="button" onClick={onCancel} disabled={locked} className={BUTTON.secondary}>
					Cancel
				</button>
				<button type="button" onClick={onConfirm} disabled={busy || locked} className={BUTTON.danger}>
					{confirmLabel}
				</button>
			</div>
		</Dialog>
	);
}
