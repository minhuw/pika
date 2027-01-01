/**
 * Canonical single-box composer frame (`ComposerFrame`) and round 28 px submit/stop button (`ComposerSubmitButton`)
 * per `DESIGN_SYSTEM.md`: borderless top context chips, auto-grow sans textarea, quiet bottom control rail,
 * and a round 28 px solid dark Send/Stop button in every composer.
 */
import type { ComponentPropsWithoutRef, ReactNode, Ref } from "react";
import { Button, type ButtonProps } from "./button";
import { cn } from "./utils";

export interface ComposerFrameProps {
	/** Ref attached to the `.surface-composer` card element (e.g. for Base UI `PopoverContent` anchoring). */
	frameRef?: Ref<HTMLDivElement>;
	/** Banners rendered directly above the composer box (reply bar, routing banner, error alert). */
	before?: ReactNode;
	/** Positioned overlays anchored relative to the composer container (autocomplete/mention listbox). */
	overlay?: ReactNode;
	/** Full-width slot at the very top inside the card (e.g. the usage strip). */
	header?: ReactNode;
	/** Borderless top context strip inside the frame (context chips, attachments, Notify pills). */
	topStrip?: ReactNode;
	/** Main composer input area (auto-grow sans textarea). */
	children: ReactNode;
	/** Left controls in the bottom rail (model, effort, mode, attachments). */
	controlsLeft?: ReactNode;
	/** Right controls in the bottom rail (context ring, Send/Stop button). */
	controlsRight?: ReactNode;
	/** Validation or helper lines rendered directly below the composer box. */
	after?: ReactNode;
	dragActive?: boolean;
	compact?: boolean;
	overflowHidden?: boolean;
	className?: string;
	frameClassName?: string;
	frameProps?: ComponentPropsWithoutRef<"div">;
}

export function ComposerFrame({
	frameRef,
	before,
	overlay,
	header,
	topStrip,
	children,
	controlsLeft,
	controlsRight,
	after,
	dragActive = false,
	compact = false,
	overflowHidden = false,
	className,
	frameClassName,
	frameProps,
}: ComposerFrameProps) {
	return (
		<div data-slot="composer-frame" className={cn("relative w-full", className)}>
			{before}
			{overlay}
			<div
				ref={frameRef}
				{...frameProps}
				className={cn(
					"surface-composer",
					overflowHidden && "overflow-hidden",
					dragActive && "border-blue-glyph bg-blue-soft/30",
					frameClassName,
					frameProps?.className,
				)}
			>
				{header}
				{topStrip && (
					<div
						data-slot="composer-top-strip"
						className={cn("flex flex-wrap items-center gap-1.5", compact ? "px-2.5 pt-2" : "px-3 pt-2.5")}
					>
						{topStrip}
					</div>
				)}
				<div data-slot="composer-body" className={cn(compact ? "px-2.5 pt-2" : "px-3 pt-2.5")}>
					{children}
				</div>
				{(controlsLeft || controlsRight) && (
					<div
						data-slot="composer-controls"
						className={cn("flex min-w-0 flex-nowrap items-end justify-between gap-2", compact ? "px-2 pt-1 pb-2" : "px-2.5 pt-1.5 pb-2.5")}
					>
						<div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1">{controlsLeft}</div>
						<div className="flex shrink-0 items-center gap-1.5">{controlsRight}</div>
					</div>
				)}
			</div>
			{after}
		</div>
	);
}

export interface ComposerSubmitButtonProps extends Omit<ButtonProps, "size" | "variant"> {
	/** Required accessible label (e.g. `"Send message"` or `"Stop"`). */
	label: string;
	/** Running stop state uses the same round 28 px slot (`DESIGN_SYSTEM.md`). */
	stopping?: boolean;
}

export function ComposerSubmitButton({ label, stopping = false, className, ...props }: ComposerSubmitButtonProps) {
	return (
		<Button
			variant="default"
			size="icon"
			aria-label={label}
			data-slot="composer-submit"
			data-stopping={stopping ? "true" : undefined}
			className={cn("rounded-full", className)}
			{...props}
		/>
	);
}
