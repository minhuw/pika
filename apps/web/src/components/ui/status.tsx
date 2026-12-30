/**
 * Canonical status and metadata primitives (`StatusDot`, `StatusLabel`, `MetaLine`).
 * Follows `DESIGN_SYSTEM.md`: amber waits/needs attention, blue runs, green is online/done, red failed;
 * colour never stands alone — pair `StatusDot` with words (`StatusLabel`) or an explicit accessible label.
 */
import { Fragment, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { cn } from "./utils";

export type StatusTone = "neutral" | "blue" | "green" | "yellow" | "red";

const DOT_SOLID: Record<StatusTone, string> = {
	neutral: "bg-subtle",
	blue: "bg-blue-glyph",
	green: "bg-green-glyph",
	yellow: "bg-yellow-glyph",
	red: "bg-red-glyph",
};

const LABEL_TONE: Record<StatusTone, string> = {
	neutral: "text-muted",
	blue: "text-blue",
	green: "text-green",
	yellow: "text-yellow",
	red: "text-red",
};

export interface StatusDotProps extends ComponentPropsWithoutRef<"span"> {
	tone?: StatusTone;
	size?: "sm" | "md";
	/** Pulse gently to indicate live running/busy work. */
	pulse?: boolean;
	/** Hollow ring for offline/inactive states. */
	hollow?: boolean;
	/** Accessible label when rendered without adjacent status text. */
	label?: string;
}

export function StatusDot({
	tone = "neutral",
	size = "md",
	pulse = false,
	hollow = false,
	label,
	className,
	...props
}: StatusDotProps) {
	return (
		<span
			data-slot="status-dot"
			role={label ? "img" : undefined}
			aria-label={label}
			aria-hidden={label ? undefined : true}
			className={cn(
				"inline-block shrink-0 rounded-full",
				size === "sm" ? "size-1.5" : "size-2",
				hollow ? "border border-subtle/75 bg-transparent" : DOT_SOLID[tone],
				pulse && "running-dot",
				className,
			)}
			{...props}
		/>
	);
}

export interface StatusLabelProps extends ComponentPropsWithoutRef<"span"> {
	tone?: StatusTone;
	pulse?: boolean;
	hollow?: boolean;
	/** Optional leading icon instead of the default status dot. */
	icon?: ReactNode;
	children: ReactNode;
}

export function StatusLabel({
	tone = "neutral",
	pulse = false,
	hollow = false,
	icon,
	children,
	className,
	...props
}: StatusLabelProps) {
	return (
		<span
			data-slot="status-label"
			className={cn("inline-flex items-center gap-1.5 text-meta font-medium whitespace-nowrap", LABEL_TONE[tone], className)}
			{...props}
		>
			{icon ?? <StatusDot tone={tone} pulse={pulse} hollow={hollow} />}
			<span>{children}</span>
		</span>
	);
}

export interface MetaLineProps extends ComponentPropsWithoutRef<"div"> {
	/** Quiet metadata items joined with `·`; falsy entries (`null`, `undefined`, `false`, `""`) are omitted. */
	items?: readonly ReactNode[];
	children?: ReactNode;
}

export function MetaLine({ items, children, className, ...props }: MetaLineProps) {
	const visible = items ? items.filter((item) => item !== null && item !== undefined && item !== false && item !== "") : null;
	return (
		<div
			data-slot="meta-line"
			className={cn("flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-meta text-muted", className)}
			{...props}
		>
			{visible
				? visible.map((item, idx) => (
						<Fragment key={idx}>
							{idx > 0 && (
								<span aria-hidden="true" className="text-subtle select-none">
									·
								</span>
							)}
							<span className="min-w-0">{item}</span>
						</Fragment>
					))
				: children}
		</div>
	);
}
