/**
 * Canonical non-occluding save footer (`SaveBar`): a `shrink-0` flex footer anchored below the scroll container
 * (`border-t border-line bg-page/95`) so unsaved-changes actions never float over or slice form inputs.
 */
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { Button } from "./button";
import { StatusLabel } from "./status";
import { cn } from "./utils";

export interface SaveBarProps extends ComponentPropsWithoutRef<"div"> {
	dirty: boolean;
	saving?: boolean;
	disabled?: boolean;
	/** Custom status content; defaults to an amber `StatusLabel` saying "Unsaved changes". */
	status?: ReactNode;
	error?: ReactNode;
	leading?: ReactNode;
	onDiscard?: () => void;
	discardLabel?: string;
	onSave?: () => void;
	saveLabel?: string;
	savingLabel?: string;
	/** Form ID when Save submits an associated `<form>`. */
	form?: string;
	/** Extra attributes for the save `<button>` itself (e.g. test hooks), distinct from the bar container. */
	saveButtonProps?: ComponentPropsWithoutRef<"button"> & Record<`data-${string}`, string | undefined>;
	/** Keep rendered even when `!dirty` (e.g. inline form footers); defaults to hiding when clean and error-free. */
	alwaysVisible?: boolean;
}

export function SaveBar({
	dirty,
	saving = false,
	disabled = false,
	status,
	error,
	leading,
	onDiscard,
	discardLabel = "Discard",
	onSave,
	saveLabel = "Save",
	savingLabel = "Saving…",
	form,
	saveButtonProps,
	alwaysVisible = false,
	className,
	...props
}: SaveBarProps) {
	if (!alwaysVisible && !dirty && !error) return null;
	return (
		<div
			data-slot="save-bar"
			data-dirty={dirty ? "true" : "false"}
			className={cn("flex shrink-0 items-center justify-between gap-3 border-t border-line bg-page/95 px-5 py-2.5", className)}
			{...props}
		>
			<div className="flex min-w-0 items-center gap-2.5">
				{leading}
				{error ? (
					<span role="alert" className="truncate text-meta text-red">
						{error}
					</span>
				) : status !== undefined ? (
					status
				) : dirty ? (
					<StatusLabel tone="yellow">Unsaved changes</StatusLabel>
				) : null}
			</div>
			<div className="flex shrink-0 items-center gap-2">
				{onDiscard && dirty && (
					<Button type="button" variant="secondary" size="sm" disabled={saving} onClick={onDiscard}>
						{discardLabel}
					</Button>
				)}
				{(onSave || form) && (
					<Button
						{...saveButtonProps}
						type={form ? "submit" : "button"}
						form={form}
						variant={dirty ? "default" : "secondary"}
						size="sm"
						disabled={disabled || saving || (!form && !dirty)}
						onClick={form ? undefined : onSave}
					>
						{saving ? savingLabel : saveLabel}
					</Button>
				)}
			</div>
		</div>
	);
}
