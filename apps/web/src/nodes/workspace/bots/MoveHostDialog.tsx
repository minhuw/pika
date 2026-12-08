import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { UI_ICON_STROKE } from "../../../components/icons";
import { Button } from "../../../components/ui-shadcn/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../../../components/ui-shadcn/dialog";
import { errorText } from "./types";

export interface MoveHostDialogProps {
	open: boolean;
	botName: string;
	fromNodeName: string;
	targetNodeId: string | null;
	targetNodeName: string;
	targetNodeOnline: boolean;
	onOpenChange: (open: boolean) => void;
	onConfirm: (hostNodeId: string | null) => Promise<void>;
}

export function MoveHostDialog({
	open,
	botName,
	fromNodeName,
	targetNodeId,
	targetNodeName,
	targetNodeOnline,
	onOpenChange,
	onConfirm,
}: MoveHostDialogProps) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const handleConfirm = async () => {
		setBusy(true);
		setError(null);
		try {
			await onConfirm(targetNodeId);
			onOpenChange(false);
		} catch (failure) {
			setError(errorText(failure));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-[440px] rounded-[14px]" data-move-bot-dialog="">
				<DialogTitle>Move {botName} to another machine?</DialogTitle>
				<DialogDescription>
					Reassigning this bot stops schedules on the previous host, reroutes buffered webhooks, and materializes{" "}
					<code className="code-chip">SOUL.md</code> and <code className="code-chip">MEMORY.md</code> on the new host.
				</DialogDescription>

				<div className="mt-3 flex items-center gap-2 rounded-[6px] bg-soft px-3 py-2 text-[13px] text-ink">
					<span className="truncate text-muted">{fromNodeName}</span>
					<ArrowRight size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-subtle" aria-hidden="true" />
					<span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-ink">
						{targetNodeId && (
							<span
								className={targetNodeOnline ? "size-2 shrink-0 rounded-full bg-green-glyph" : "size-2 shrink-0 rounded-full bg-subtle"}
								aria-hidden="true"
							/>
						)}
						<span className="truncate">{targetNodeName}</span>
					</span>
				</div>

				<p className="mt-3 text-[12px] leading-[1.5] text-muted">
					Local checkouts, uncommitted files, and filesystem paths from earlier machines do not carry over. The bot is explicitly
					informed of this machine change in its prompt before acting.
				</p>

				{error && (
					<p role="alert" className="mt-2 text-[12px] text-red">
						{error}
					</p>
				)}

				<DialogFooter>
					<Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
						Cancel
					</Button>
					<Button type="button" onClick={() => void handleConfirm()} disabled={busy} data-confirm-move-bot="">
						{busy ? "Moving…" : targetNodeId ? `Move to ${targetNodeName}` : "Unassign host"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
