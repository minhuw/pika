import type { ReactNode } from "react";
import { cn } from "./utils";

/** Every top-level page's column, so page titles start at the same x on every page. */
export const PAGE_COLUMN = "mx-auto w-full max-w-[1240px] px-8 max-sm:px-4";

/** A top-level page: the shared column and top padding; `className` adds the bottom padding. */
export function Page({ children, className }: { children: ReactNode; className?: string }) {
	return <div className={cn(PAGE_COLUMN, "pt-8", className)}>{children}</div>;
}

/** The page's title; `badges` (status pills) follow its last word inline, at the cap height. */
export function PageTitle({ children, badges }: { children: ReactNode; badges?: ReactNode }) {
	const title = "font-semibold";
	if (!badges) return <h1 className={cn("text-title break-words text-balance", title)}>{children}</h1>;
	// No wrap between the title's last word and the badges, so they move to the next line together.
	return (
		<div className="text-title break-words whitespace-nowrap">
			<h1 className={cn("inline whitespace-normal", title)}>{children}</h1>
			<span className="ml-3 inline-flex gap-1.5 align-[4px] text-meta" data-title-badges="">
				{badges}
			</span>
		</div>
	);
}
