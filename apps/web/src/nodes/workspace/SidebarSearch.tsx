import { Search } from "lucide-react";
import type { RefObject } from "react";
import { UI_ICON_STROKE } from "../../components/icons";

export interface SidebarSearchProps {
	inputRef: RefObject<HTMLInputElement | null>;
	open: boolean;
	value: string;
	onChange: (value: string) => void;
	onClose: () => void;
	onArrowDown?: () => void;
	placeholder: string;
	ariaLabel: string;
	inputAttrs?: Record<string, string>;
}

/**
 * On-demand Graphite Flat Compact sidebar filter input (shared by Agents and Conversations):
 * occupies zero height at rest (search lives in the single top-bar Quick Switcher), expanding
 * in-place only when summoned via `rail.filter` (`⌥⌘F`) or `/` in the list, and collapsing
 * back on Escape or empty blur.
 */
export function SidebarSearch({
	inputRef,
	open,
	value,
	onChange,
	onClose,
	onArrowDown,
	placeholder,
	ariaLabel,
	inputAttrs,
}: SidebarSearchProps) {
	if (!open && value.length === 0) return null;
	return (
		<div className="shrink-0 px-2 pb-1.5">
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
		</div>
	);
}
