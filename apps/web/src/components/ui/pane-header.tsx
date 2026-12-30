/**
 * Canonical `44px` (`h-11`) top pane bar (`DESIGN_SYSTEM.md`): left holds what is open (leading/title/breadcrumbs),
 * right holds thread/pane state first and actions after.
 */
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "./utils";

const SURFACE_CLASSES = {
	page: "bg-page",
	sidebar: "bg-sidebar",
	soft: "bg-soft",
} as const;

export interface PaneHeaderProps extends Omit<ComponentPropsWithoutRef<"header">, "title"> {
	as?: "header" | "div";
	title?: ReactNode;
	subtitle?: ReactNode;
	leading?: ReactNode;
	actions?: ReactNode;
	surface?: keyof typeof SURFACE_CLASSES;
	children?: ReactNode;
}

export function PaneHeader({
	as = "header",
	title,
	subtitle,
	leading,
	actions,
	surface = "page",
	className,
	children,
	...props
}: PaneHeaderProps) {
	const Tag = as;
	return (
		<Tag
			data-slot="pane-header"
			className={cn(
				"flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line px-4",
				SURFACE_CLASSES[surface],
				className,
			)}
			{...props}
		>
			<div className="flex min-w-0 flex-1 items-center gap-2">
				{leading}
				{title !== undefined && (
					<div className="flex min-w-0 items-baseline gap-2">
						<span className="truncate text-section font-semibold text-ink">{title}</span>
						{subtitle !== undefined && <span className="truncate text-meta text-muted">{subtitle}</span>}
					</div>
				)}
				{children}
			</div>
			{actions !== undefined && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
		</Tag>
	);
}
