import type { ReactNode } from "react";
import { Icon, type IconName, uiIcon } from "../icons";
import { cn } from "./utils";

export type Tone = "neutral" | "accent" | "red" | "green" | "yellow" | "blue";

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
		<div role={tone === "red" ? "alert" : "note"} className={cn("flex gap-3 rounded-md px-4 py-3", style.box)} data-callout={tone}>
			<Icon name={icon ?? style.icon} className={cn("mt-0.5 shrink-0", style.iconTone)} />
			<div className="min-w-0 flex-1">
				{title && <div className={cn("font-medium", style.titleTone)}>{title}</div>}
				{children && <div className={cn(title ? "mt-1" : undefined, "min-w-0")}>{children}</div>}
			</div>
		</div>
	);
}

/** Dismissible status/error Callout banner shared across settings and workspace views. */
export function DismissibleNotice({
	tone,
	text,
	onDismiss,
	className,
}: {
	tone: "green" | "red";
	text: string;
	onDismiss: () => void;
	className?: string;
}) {
	return (
		<div className={className}>
			<Callout tone={tone}>
				<div className="flex items-center justify-between gap-2 text-meta">
					<span>{text}</span>
					<button
						type="button"
						onClick={onDismiss}
						aria-label="Dismiss notice"
						className="inline-flex size-5 items-center justify-center rounded-xs text-muted hover:bg-hover hover:text-ink"
					>
						<Icon name="close" {...uiIcon(14)} />
					</button>
				</div>
			</Callout>
		</div>
	);
}
