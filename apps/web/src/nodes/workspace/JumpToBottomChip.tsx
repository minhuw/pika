import { ArrowDown } from "lucide-react";
import { uiIcon } from "../../components/icons";
import { Button } from "../../components/ui";

/**
 * The transcript always ends with `pb-10`, so the floating chip (28 px, in a 28 px strip above the composer's edge)
 * never covers the last readable line and no text moves when it comes or goes. Where there is room beside the column
 * the strip turns transparent and the chip moves beside it.
 */
export function JumpToBottomChip({
	visible,
	hasUnread,
	onClick,
	beside = false,
}: {
	visible: boolean;
	hasUnread: boolean;
	onClick: () => void;
	beside?: boolean;
}) {
	if (!visible) return null;
	return (
		<div
			className="pointer-events-none absolute inset-x-0 bottom-0 z-[2] flex h-7 items-center justify-center bg-page"
			data-jump-room=""
			data-jump-beside={beside ? "true" : "false"}
		>
			<Button
				type="button"
				variant="outline"
				size="icon-sm"
				onClick={onClick}
				aria-label="Jump to bottom"
				data-jump-to-bottom=""
				data-jump-unread={hasUnread ? "true" : "false"}
				className="hud-pop pointer-events-auto relative rounded-full font-medium text-ink shadow-float active:scale-[var(--scale-press)]"
			>
				{hasUnread && (
					<span data-jump-unread-dot="" className="absolute -top-px -right-px size-1.5 rounded-full bg-blue-glyph" aria-hidden="true" />
				)}
				<ArrowDown {...uiIcon(14)} className="shrink-0 text-muted" />
			</Button>
		</div>
	);
}
