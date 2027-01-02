import { type ReactNode, useId, useRef } from "react";
import { Button } from "./button";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "./dialog";

/**
 * Modal confirmation dialog built on Base UI `Dialog` and `Button`: Cancel receives initial focus; `busy` disables
 * confirmation; `locked` also disables Cancel, Escape, and dismissal while the confirmed action runs.
 */
export function ConfirmDialog({
	title,
	children,
	confirmLabel,
	busy = false,
	locked = false,
	confirmDisabled = false,
	label,
	onConfirm,
	onCancel,
}: {
	title: string;
	children?: ReactNode;
	confirmLabel: string;
	busy?: boolean;
	locked?: boolean;
	confirmDisabled?: boolean;
	label?: string;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const cancelRef = useRef<HTMLButtonElement>(null);
	const titleId = useId();
	return (
		<Dialog
			open
			modal
			disablePointerDismissal={locked}
			onOpenChange={(open, details) => {
				if (open) return;
				if (locked) {
					details.cancel();
					if (details.reason === "escape-key") details.event?.preventDefault();
					return;
				}
				onCancel();
			}}
		>
			<DialogContent aria-labelledby={titleId} data-dialog={label} initialFocus={cancelRef}>
				<DialogTitle id={titleId}>{title}</DialogTitle>
				{children ? <div className="mt-2 text-ui text-muted">{children}</div> : null}
				<DialogFooter>
					<Button ref={cancelRef} type="button" variant="secondary" size="md" onClick={onCancel} disabled={locked}>
						Cancel
					</Button>
					<Button type="button" variant="destructive" size="md" onClick={onConfirm} disabled={busy || locked || confirmDisabled}>
						{confirmLabel}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
