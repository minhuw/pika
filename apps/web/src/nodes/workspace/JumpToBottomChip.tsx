import { ArrowDown } from "lucide-react";
import { uiIcon } from "../../components/icons";
import { Button } from "../../components/ui";

/**
 * The transcript always ends with `pb-10`, so the floating chip (28 px, centred 8 px above the composer's edge)
 * never covers the last readable line and no text moves when it comes or goes.
 */
export function JumpToBottomChip({ visible, hasUnread, onClick }: { visible: boolean; hasUnread: boolean; onClick: () => void }) {
	if (!visible) return null;
	return (
		<div className="pointer-events-none absolute inset-x-0 bottom-2 z-[2] flex justify-center" data-jump-room="">
			<Button
				type="button"
				variant="outline"
				size="sm"
				onClick={onClick}
				aria-label="Jump to bottom"
				data-jump-to-bottom=""
				data-jump-unread={hasUnread ? "true" : "false"}
				className="hud-pop pointer-events-auto rounded-full font-medium text-ink shadow-float active:scale-[var(--scale-press)]"
			>
				{hasUnread && <span className="size-1.5 shrink-0 rounded-full bg-blue-glyph" data-jump-unread-dot="" aria-hidden="true" />}
				<span>Jump to bottom</span>
				<ArrowDown {...uiIcon(14)} className="shrink-0 text-muted" />
			</Button>
		</div>
	);
}
