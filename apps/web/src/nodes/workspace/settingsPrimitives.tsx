import type { ReactNode } from "react";
import { Icon } from "../../components/icons";
import { Callout, cx } from "../../components/ui";

export { errorMessage } from "./threadCanvasHooks";

/** Standard Graphite Flat Compact bordered setting row (`title` + optional `description` on left, control on right). */
export function SettingRow({
	title,
	description,
	right,
	stackOnMobile = false,
	bordered = true,
	className,
	children,
}: {
	title: ReactNode;
	description?: ReactNode;
	right?: ReactNode;
	stackOnMobile?: boolean;
	bordered?: boolean;
	className?: string;
	children?: ReactNode;
}) {
	const headerClass = stackOnMobile
		? "flex flex-col justify-between gap-2.5 sm:flex-row sm:items-center"
		: "flex items-center justify-between gap-4";
	const content = (
		<>
			<div className="min-w-0 flex-1">
				<div className="text-[13px] font-medium text-ink">{title}</div>
				{description && <div className="text-[12px] text-muted">{description}</div>}
			</div>
			{right}
		</>
	);
	if (children) {
		return (
			<div className={cx(bordered && "border-b border-line", "py-3", className)}>
				<div className={headerClass}>{content}</div>
				{children}
			</div>
		);
	}
	return <div className={cx(headerClass, bordered && "border-b border-line", "py-3", className)}>{content}</div>;
}

/** Shared chevron-toggled disclosure row used across Desktop Advanced, Node Management, and Direct Providers. */
export function SettingsDisclosure({
	open,
	onToggle,
	title,
	subtitle,
	badge,
	iconSize = 13,
	titleClassName = "text-[13px] font-medium text-ink",
	buttonClassName,
	buttonAttrs,
	panelAttrs,
	panelClassName = "mt-2 pl-5",
	children,
}: {
	open: boolean;
	onToggle: () => void;
	title: ReactNode;
	subtitle?: ReactNode;
	badge?: ReactNode;
	iconSize?: number;
	titleClassName?: string;
	buttonClassName?: string;
	buttonAttrs?: Record<string, string>;
	panelAttrs?: Record<string, string>;
	panelClassName?: string;
	children: ReactNode;
}) {
	return (
		<>
			<button
				type="button"
				onClick={onToggle}
				aria-expanded={open}
				{...buttonAttrs}
				className={cx(
					"-mx-1 flex w-[calc(100%+8px)] items-center justify-between gap-2 rounded-[4px] px-1 text-left transition-colors duration-[120ms] hover:bg-hover",
					subtitle ? "py-1" : "h-7",
					buttonClassName,
				)}
			>
				<span className={cx("flex min-w-0 items-center", subtitle ? "gap-2" : "gap-1.5")}>
					<Icon name={open ? "chevronDown" : "chevronRight"} size={iconSize} className="shrink-0 text-muted" />
					{subtitle ? (
						<span className="min-w-0">
							<span className={cx("block", titleClassName)}>{title}</span>
							<span className="block text-[12px] text-muted">{subtitle}</span>
						</span>
					) : (
						<span className={titleClassName}>{title}</span>
					)}
				</span>
				{badge && <span className="shrink-0">{badge}</span>}
			</button>
			{open && (
				<div className={panelClassName} {...panelAttrs}>
					{children}
				</div>
			)}
		</>
	);
}

/** Dismissible status/error Callout banner shared across settings views. */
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
				<div className="flex items-center justify-between gap-2 text-[12px]">
					<span>{text}</span>
					<button
						type="button"
						onClick={onDismiss}
						aria-label="Dismiss notice"
						className="inline-flex size-5 items-center justify-center rounded-[3px] text-muted hover:bg-hover hover:text-ink"
					>
						<Icon name="close" size={12} />
					</button>
				</div>
			</Callout>
		</div>
	);
}
