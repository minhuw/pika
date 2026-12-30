/**
 * Calm semantic inline alert banner: a tinted strip with a matching status icon and optional title.
 * Use for transient inline notices (on-demand load failures, composer warnings) instead of hand-styled
 * `bg-yellow-soft` / `bg-red-soft` divs. `danger` announces assertively (`role="alert")`; the calmer tones
 * use `role="note"` so they do not interrupt assistive technology.
 */
import type { ComponentProps, ReactNode } from "react";
import { Icon, type IconName, uiIcon } from "../icons";
import { cn } from "./utils";

export type AlertTone = "info" | "warning" | "danger";

const ALERT_TONES: Record<AlertTone, { box: string; icon: IconName; iconTone: string; titleTone?: string }> = {
	info: { box: "border border-blue/25 bg-blue-soft", icon: "info", iconTone: "text-blue" },
	warning: { box: "border border-yellow/30 bg-yellow-soft/60", icon: "alert", iconTone: "text-yellow", titleTone: "text-yellow" },
	danger: { box: "border border-red/25 bg-red-soft", icon: "alert", iconTone: "text-red", titleTone: "text-red" },
};

export interface AlertProps extends Omit<ComponentProps<"div">, "title" | "role"> {
	tone?: AlertTone;
	icon?: IconName;
	title?: ReactNode;
	children?: ReactNode;
}

function Alert({ tone = "info", icon, title, children, className, ...props }: AlertProps) {
	const style = ALERT_TONES[tone];
	return (
		<div
			data-slot="alert"
			data-tone={tone}
			role={tone === "danger" ? "alert" : "note"}
			className={cn("flex items-start gap-2.5 rounded-sm px-3 py-2 text-ui text-ink", style.box, className)}
			{...props}
		>
			<Icon name={icon ?? style.icon} {...uiIcon(14)} className={cn("mt-0.5 shrink-0", style.iconTone)} />
			<div className="min-w-0 flex-1">
				{title ? <div className={cn("font-medium", style.titleTone)}>{title}</div> : null}
				{children ? <div className={cn(title ? "mt-0.5" : undefined, "min-w-0")}>{children}</div> : null}
			</div>
		</div>
	);
}

export { Alert };
