/**
 * Canonical `24px` bottom status line used by Code and by LaTeX/Typst documents (`docs/specs/DESIGN_SYSTEM.md`).
 * The bar and its items hold only closed scales: 12 px text (`text-meta`), 14 px icons, 24 px controls, 4 px corners.
 */
import type { ComponentProps } from "react";
import { Pressable } from "./pressable";
import { cn } from "./utils";

/** One interactive item of a status line. */
export const STATUS_BAR_ITEM =
	"inline-flex h-5 shrink-0 items-center gap-1 rounded-xs px-1.5 text-meta text-muted transition-colors outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph disabled:hover:bg-transparent disabled:hover:text-muted";

/** One static item of a status line. */
export const STATUS_BAR_STATIC = "inline-flex h-5 shrink-0 items-center gap-1 px-1.5 text-meta text-muted";

export function StatusBar({ className, ...props }: ComponentProps<"footer">) {
	return (
		<footer
			className={cn(
				"@container flex h-6 shrink-0 items-center justify-between gap-2 border-t border-line bg-sidebar px-2 text-meta text-muted tnum select-none",
				className,
			)}
			{...props}
		/>
	);
}

export function StatusBarGroup({ className, ...props }: ComponentProps<"div">) {
	return <div className={cn("flex min-w-0 items-center gap-1 overflow-hidden", className)} {...props} />;
}

export function StatusBarItem({ className, ...props }: ComponentProps<typeof Pressable>) {
	return <Pressable className={cn(STATUS_BAR_ITEM, className)} {...props} />;
}

export function StatusBarText({ className, ...props }: ComponentProps<"span">) {
	return <span className={cn(STATUS_BAR_STATIC, className)} {...props} />;
}
