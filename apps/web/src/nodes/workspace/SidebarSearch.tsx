import { Search } from "lucide-react";
import type { RefObject } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { tip } from "../chrome/Tooltips";
import type { ActionId } from "../keys";

export interface SidebarSearchProps {
	inputRef: RefObject<HTMLInputElement | null>;
	open: boolean;
	value: string;
	onChange: (value: string) => void;
	onOpen: () => void;
	onClose: () => void;
	onArrowDown?: () => void;
	placeholder: string;
	ariaLabel: string;
	tooltip: string;
	tooltipAction?: ActionId;
	shortcut?: string;
	toggleAttrs?: Record<string, string>;
	inputAttrs?: Record<string, string>;
}

/**
 * Shared Graphite Flat Compact top-of-sidebar search control (used by both Agents and Conversations):
 * a quiet recessed pill button at rest (`Search` + optional shortcut hint) that expands in-place
 * into a focused `<input type="search">` on click or shortcut, collapsing back on Escape or empty blur.
 */
export function SidebarSearch({
	inputRef,
	open,
	value,
	onChange,
	onOpen,
	onClose,
	onArrowDown,
	placeholder,
	ariaLabel,
	tooltip,
	tooltipAction,
	shortcut,
	toggleAttrs,
	inputAttrs,
}: SidebarSearchProps) {
	const showInput = open || value.length > 0;
	return (
		<div className="shrink-0 px-2 pb-1.5">
			{showInput ? (
				<div className="relative flex items-center">
					<Search
						size={14}
						strokeWidth={UI_ICON_STROKE}
						absoluteStrokeWidth
						className="pointer-events-none absolute left-2.5 text-subtle"
						aria-hidden="true"
					/>
					<input
						ref={inputRef}
						type="search"
						className="h-[28px] w-full rounded-[4px] border border-[var(--ws-line-strong,var(--color-line-strong))] bg-[var(--ws-inset,var(--color-page))] pr-2.5 pl-8 text-[13px] text-ink outline-none placeholder:text-subtle focus-visible:border-accent"
						placeholder={placeholder}
						aria-label={ariaLabel}
						value={value}
						spellCheck={false}
						onChange={(event) => onChange(event.target.value)}
						onBlur={() => {
							if (!value.trim()) {
								onChange("");
								onClose();
							}
						}}
						onKeyDown={(event) => {
							if (event.key === "Escape") {
								event.preventDefault();
								event.stopPropagation();
								onChange("");
								onClose();
							} else if (event.key === "ArrowDown" && onArrowDown) {
								event.preventDefault();
								onArrowDown();
							}
						}}
						{...inputAttrs}
					/>
				</div>
			) : (
				<button
					type="button"
					aria-label={ariaLabel}
					aria-pressed={false}
					onClick={onOpen}
					{...(tooltipAction ? tip(tooltip, tooltipAction) : tip(tooltip))}
					className="flex h-[28px] w-full items-center gap-2 rounded-[4px] border border-[var(--ws-line,var(--color-line))] bg-[var(--ws-subtle,var(--color-soft))] px-2.5 text-left text-[13px] text-muted transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink"
					{...toggleAttrs}
				>
					<Search
						size={14}
						strokeWidth={UI_ICON_STROKE}
						absoluteStrokeWidth
						className="shrink-0 text-subtle"
						aria-hidden="true"
					/>
					<span className="min-w-0 flex-1 truncate">Search</span>
					{shortcut && <span className="shrink-0 font-mono text-[11px] text-subtle">{shortcut}</span>}
				</button>
			)}
		</div>
	);
}
