/**
 * Canonical section, row-list, row, and disclosure primitives (`Section`, `RowList`, `Row`, `Disclosure`).
 *
 * Key invariants (`DESIGN_SYSTEM.md`):
 * - `Section` titles use the 15 px section heading role (`text-section font-semibold`). In a narrow pane
 *   `density="compact"` has a quiet 12 px title in a 28 px head, over `Row`s of the same density.
 * - `Row layout="form"` stacks by its own width, not by the window: it is the nearest `@container` of its controls.
 * - `RowList` owns dividers (`divide-y divide-line`) so individual `Row`s NEVER draw trailing bottom borders
 *   or produce twin hairlines.
 * - `Disclosure` is built on Base UI `Collapsible` (`CollapsibleTrigger` + animated `CollapsiblePanel`),
 *   replacing both `ui.tsx`'s `Toggle` and `settingsPrimitives.tsx`'s raw-button `SettingsDisclosure`.
 */
import { ChevronRight } from "lucide-react";
import { type ComponentPropsWithoutRef, type ReactNode, useId, useState } from "react";
import { UI_ICON_STROKE, type UiIconSize } from "../icons";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./collapsible";
import { cn } from "./utils";

export interface SectionProps extends Omit<ComponentPropsWithoutRef<"section">, "title"> {
	title?: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	/** Draw a top hairline divider before stacked sections. */
	divider?: boolean;
	density?: "default" | "compact";
	/** Stands beside the title: a number, or an `AttentionCount`. */
	count?: ReactNode;
	children?: ReactNode;
}

export function Section({
	title,
	description,
	actions,
	divider = false,
	density = "default",
	count,
	className,
	children,
	...props
}: SectionProps) {
	const headingId = useId();
	const countNode = count !== undefined && count !== null && <span className="shrink-0 text-meta text-subtle tnum">{count}</span>;
	if (density === "compact") {
		return (
			<section
				data-slot="section"
				data-density="compact"
				aria-labelledby={title ? headingId : undefined}
				className={cn(divider && "border-t border-line pt-3", className)}
				{...props}
			>
				{(title || actions) && (
					<div className="flex h-7 items-center gap-1.5">
						{title && (
							<h2 id={headingId} className="min-w-0 truncate text-meta font-medium text-subtle">
								{title}
							</h2>
						)}
						{countNode}
						{actions && <div className="ml-auto flex shrink-0 items-center gap-1">{actions}</div>}
					</div>
				)}
				{description && <p className="mb-1 text-meta text-muted">{description}</p>}
				{children}
			</section>
		);
	}
	return (
		<section
			data-slot="section"
			aria-labelledby={title ? headingId : undefined}
			className={cn(divider && "border-t border-line pt-6", className)}
			{...props}
		>
			{(title || description || actions) && (
				<div className="mb-3 flex items-start justify-between gap-4">
					<div className="min-w-0 flex-1">
						{title && (
							<div className="flex items-center gap-2">
								<h2 id={headingId} className="text-section font-semibold text-ink">
									{title}
								</h2>
								{countNode}
							</div>
						)}
						{description && <p className="mt-0.5 text-meta text-muted">{description}</p>}
					</div>
					{actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
				</div>
			)}
			{children}
		</section>
	);
}

export interface RowListProps extends ComponentPropsWithoutRef<"div"> {
	as?: "div" | "ul";
	/** Draw a hairline above the first row; never adds a trailing bottom border on the last row. */
	topBorder?: boolean;
}

export function RowList({ as = "div", topBorder = false, className, children, ...props }: RowListProps) {
	if (as === "ul") {
		return (
			<ul
				data-slot="row-list"
				className={cn("divide-y divide-line", topBorder && "border-t border-line", className)}
				{...(props as ComponentPropsWithoutRef<"ul">)}
			>
				{children}
			</ul>
		);
	}
	return (
		<div data-slot="row-list" className={cn("divide-y divide-line", topBorder && "border-t border-line", className)} {...props}>
			{children}
		</div>
	);
}

export interface RowProps extends Omit<ComponentPropsWithoutRef<"div">, "title"> {
	layout?: "split" | "form";
	/** `compact`: one line of 28 px (44 on a phone) with a 24 px `leading` slot; the title is cut, `children` stand below. */
	density?: "default" | "compact";
	title: ReactNode;
	description?: ReactNode;
	leading?: ReactNode;
	right?: ReactNode;
	stackOnMobile?: boolean;
	/** Associates the title `<label>` with a form control when `layout="form"`. */
	htmlFor?: string;
	children?: ReactNode;
}

export function Row({
	layout = "split",
	density = "default",
	title,
	description,
	leading,
	right,
	stackOnMobile = false,
	htmlFor,
	className,
	children,
	...props
}: RowProps) {
	if (layout === "form") {
		return (
			<div data-slot="row" className={cn("@container py-3", className)} {...props}>
				<div className="grid grid-cols-[180px_1fr] items-start gap-4 @max-[559px]:grid-cols-1">
					<div className="min-w-0 pt-1">
						{htmlFor ? (
							<label htmlFor={htmlFor} className="block text-ui font-medium text-ink">
								{title}
							</label>
						) : (
							<div className="text-ui font-medium text-ink">{title}</div>
						)}
						{description && <div className="mt-0.5 text-meta text-muted">{description}</div>}
					</div>
					<div className="min-w-0">{right ?? children}</div>
				</div>
			</div>
		);
	}

	if (density === "compact") {
		const line = (
			<>
				{leading && <span className="grid size-6 shrink-0 place-items-center">{leading}</span>}
				<span className="min-w-0 flex-1 truncate text-ui text-ink">
					{title}
					{description && <span className="ml-1.5 text-meta text-muted">{description}</span>}
				</span>
				{right && <span className="flex shrink-0 items-center gap-1 text-meta text-subtle tnum">{right}</span>}
			</>
		);
		const lineClass = "flex h-7 min-w-0 items-center gap-2 max-sm:h-11";
		if (children) {
			return (
				<div data-slot="row" data-density="compact" className={className} {...props}>
					<div className={lineClass}>{line}</div>
					{children}
				</div>
			);
		}
		return (
			<div data-slot="row" data-density="compact" className={cn(lineClass, className)} {...props}>
				{line}
			</div>
		);
	}

	const headerClass = stackOnMobile
		? "flex flex-col justify-between gap-2.5 sm:flex-row sm:items-center"
		: "flex items-center justify-between gap-4";
	const content = (
		<>
			<div className="flex min-w-0 flex-1 items-start gap-2.5">
				{leading && <div className="mt-0.5 shrink-0">{leading}</div>}
				<div className="min-w-0 flex-1">
					<div className="text-ui font-medium text-ink">{title}</div>
					{description && <div className="text-meta text-muted">{description}</div>}
				</div>
			</div>
			{right}
		</>
	);
	if (children) {
		return (
			<div data-slot="row" className={cn("py-3", className)} {...props}>
				<div className={headerClass}>{content}</div>
				{children}
			</div>
		);
	}
	return (
		<div data-slot="row" className={cn(headerClass, "py-3", className)} {...props}>
			{content}
		</div>
	);
}

export interface DisclosureProps {
	/** Primary heading / trigger label (alias: `title`). */
	label?: ReactNode;
	title?: ReactNode;
	subtitle?: ReactNode;
	badge?: ReactNode;
	children: ReactNode;
	defaultOpen?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	/** `inline` for compact disclosures inside transcripts/drawers; `row` for full-width settings disclosures. */
	variant?: "inline" | "row";
	/** Place the chevron after the label instead of before it (e.g. a Worked row). */
	chevronAfter?: boolean;
	iconSize?: UiIconSize;
	className?: string;
	labelClassName?: string;
	titleClassName?: string;
	triggerClassName?: string;
	triggerAttrs?: Record<string, string>;
	panelClassName?: string;
	panelAttrs?: Record<string, string>;
}

export function Disclosure({
	label,
	title,
	subtitle,
	badge,
	children,
	defaultOpen = false,
	open: controlledOpen,
	onOpenChange,
	variant = "inline",
	chevronAfter = false,
	iconSize = 14,
	className,
	labelClassName,
	titleClassName,
	triggerClassName,
	triggerAttrs,
	panelClassName,
	panelAttrs,
}: DisclosureProps) {
	const [localOpen, setLocalOpen] = useState(defaultOpen);
	const open = controlledOpen ?? localOpen;
	const handleOpenChange = (value: boolean) => {
		if (controlledOpen === undefined) setLocalOpen(value);
		onOpenChange?.(value);
	};
	const heading = title ?? label;

	if (variant === "row") {
		return (
			<Collapsible open={open} onOpenChange={handleOpenChange} className={className}>
				<CollapsibleTrigger
					{...triggerAttrs}
					className={cn(
						"-mx-1 flex w-[calc(100%+8px)] items-center justify-between gap-2 rounded-xs px-1 text-left transition-colors duration-(--dur-fast) hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph",
						subtitle ? "py-1" : "h-7",
						triggerClassName,
					)}
				>
					<span className={cn("flex min-w-0 items-center", subtitle ? "gap-2" : "gap-1.5")}>
						<ChevronRight
							size={iconSize}
							strokeWidth={UI_ICON_STROKE}
							absoluteStrokeWidth
							aria-hidden="true"
							className={cn("shrink-0 text-muted transition-transform duration-150", open && "rotate-90")}
						/>
						{subtitle ? (
							<span className="min-w-0">
								<span className={cn("block", titleClassName ?? "text-ui font-medium text-ink")}>{heading}</span>
								<span className="block text-meta text-muted">{subtitle}</span>
							</span>
						) : (
							<span className={cn(titleClassName ?? "text-ui font-medium text-ink")}>{heading}</span>
						)}
					</span>
					{badge && <span className="shrink-0">{badge}</span>}
				</CollapsibleTrigger>
				<CollapsiblePanel className={cn("mt-2 pl-5", panelClassName)} {...panelAttrs}>
					{children}
				</CollapsiblePanel>
			</Collapsible>
		);
	}

	return (
		<Collapsible open={open} onOpenChange={handleOpenChange} className={className}>
			<CollapsibleTrigger
				{...triggerAttrs}
				className={cn(
					"-mx-1 flex max-w-full items-center gap-1.5 rounded-sm px-1 text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph",
					labelClassName,
					triggerClassName,
				)}
			>
				{!chevronAfter && (
					<ChevronRight
						size={iconSize}
						strokeWidth={UI_ICON_STROKE}
						absoluteStrokeWidth
						aria-hidden="true"
						className={cn("shrink-0 text-muted transition-transform duration-150", open && "rotate-90")}
					/>
				)}
				<span className="min-w-0 truncate">{heading}</span>
				{chevronAfter && (
					<ChevronRight
						size={iconSize}
						strokeWidth={UI_ICON_STROKE}
						absoluteStrokeWidth
						aria-hidden="true"
						className={cn("shrink-0 text-muted transition-transform duration-150", open && "rotate-90")}
					/>
				)}
			</CollapsibleTrigger>
			<CollapsiblePanel className={cn("mt-1 pl-[18px]", panelClassName)} {...panelAttrs}>
				{children}
			</CollapsiblePanel>
		</Collapsible>
	);
}
