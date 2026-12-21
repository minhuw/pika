import { useState } from "react";
import { ShortcutKeys } from "../components/Keycap";
import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from "../components/ui-shadcn/preview-card";
import { FAMILIES, FAMILY_LABELS } from "./kinds";
import { KindBullet } from "./parts";

const KEYS: [string, string][] = [
	["Click", "inspect a row or bar"],
	["Drag", "filter the timeline by time"],
	["⌘/Ctrl + scroll", "zoom the timeline"],
	["Shift + scroll", "pan"],
	["↑ ↓", "move"],
	["← →", "fold a turn"],
	["[ ]", "previous / next turn"],
	["Enter", "focus the inspector"],
	["/", "filter"],
	["Esc", "clear range, stop replay"],
	["?", "this help"],
];

/**
 * A `?` in the ledger's toolbar whose popover holds the keyboard shortcuts and the color legend, shown on hover or
 * focus, so neither takes room on the page.
 */
export function LedgerHelp() {
	const [open, setOpen] = useState(false);

	return (
		<div className="relative" data-ledger-help="">
			<PreviewCard open={open} onOpenChange={setOpen}>
				<PreviewCardTrigger
					delay={0}
					closeDelay={150}
					render={<button type="button" />}
					aria-label="Keyboard shortcuts and colors"
					aria-describedby={open ? "ledger-help" : undefined}
					className="inline-flex size-6 items-center justify-center rounded-sm border border-line bg-raised text-[12px] leading-none font-medium text-muted transition-colors duration-150 hover:border-line-strong hover:bg-hover hover:text-ink focus-visible:border-accent focus-visible:text-ink"
				>
					?
				</PreviewCardTrigger>
				<PreviewCardContent
					id="ledger-help"
					role="tooltip"
					side="bottom"
					align="end"
					sideOffset={6}
					className="w-[330px] px-3.5 py-3 text-[12px]"
				>
					<dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
						{KEYS.map(([key, what]) => (
							<div key={key} className="contents">
								<dt className="flex items-center">
									<ShortcutKeys chord={key} tone="subtle" decorative={false} />
								</dt>
								<dd className="text-muted">{what}</dd>
							</div>
						))}
					</dl>
					<div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 border-t border-line pt-2.5">
						{FAMILIES.map((family) => (
							<span key={family} className="flex items-center gap-2 text-muted">
								<KindBullet family={family} size={14} />
								{FAMILY_LABELS[family]}
							</span>
						))}
						<span className="flex items-center gap-2 text-muted">
							<span aria-hidden="true" className="size-3.5 rounded-full border-2 border-k-error" />
							Error
						</span>
					</div>
				</PreviewCardContent>
			</PreviewCard>
		</div>
	);
}
