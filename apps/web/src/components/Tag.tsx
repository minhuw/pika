import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import { cx } from "./ui";

/** Semantic & neutral tags aligned with cool-slate surfaces and 4px (`rounded-sm`) corners. */
const COLORS = {
	gray: "bg-soft text-muted",
	yellow: "bg-yellow-soft text-yellow",
	red: "bg-red-soft text-red",
	green: "bg-green-soft text-green",
	blue: "bg-blue-soft text-blue",
	accent: "bg-accent-soft text-accent",
} as const;

export type TagColor = keyof typeof COLORS;

/** A compact 4px-cornered semantic label. */
export function Tag({
	color = "gray",
	icon,
	title,
	mono,
	children,
}: {
	color?: TagColor;
	icon?: IconName;
	title?: string;
	mono?: boolean;
	children: ReactNode;
}) {
	return (
		<span
			className={cx(
				"inline-flex h-[18px] max-w-[240px] shrink-0 items-center gap-1 rounded-sm px-1.5 leading-none font-medium whitespace-nowrap",
				mono ? "mono text-[11px]" : "text-[11.5px]",
				COLORS[color],
			)}
			title={title}
		>
			{icon && <Icon name={icon} size={11} className="shrink-0 opacity-75" />}
			<span className="truncate">{children}</span>
		</span>
	);
}
