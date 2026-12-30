import { type KeyboardEvent, type PointerEvent, useRef } from "react";
import { cn } from "../components/ui";

/** The line of a divider in a hit area of 7px or 8px: stronger under the pointer, blue with the focus. */
export const SPLITTER_LINE =
	"outline-none before:absolute before:inset-y-0 before:left-[3px] before:w-px before:bg-line hover:before:bg-line-strong focus-visible:before:w-[2px] focus-visible:before:bg-blue-glyph";

/**
 * The size that a key on a divider asks for, within the limits: an arrow moves the divider its own way (Shift for
 * bigger steps), Home and End go to the limits. Undefined for a key that is not for the divider.
 */
export function splitterKeySize(
	event: Pick<KeyboardEvent, "key" | "shiftKey">,
	{ value, min, max, side }: { value: number; min: number; max: number; side: "left" | "right" },
): number | undefined {
	const step = (event.shiftKey ? 64 : 16) * (side === "left" ? 1 : -1);
	let next: number;
	if (event.key === "ArrowRight") next = value + step;
	else if (event.key === "ArrowLeft") next = value - step;
	else if (event.key === "Home") next = min;
	else if (event.key === "End") next = max;
	else return undefined;
	return Math.round(Math.min(max, Math.max(min, next)));
}

/**
 * A vertical divider between two panes that resizes the pane on one side: drag it, or focus it and use the arrow
 * keys (Shift for bigger steps). `side` says which pane it sizes, so dragging towards that pane shrinks it.
 */
export function Splitter({
	label,
	value,
	min,
	max,
	side,
	onChange,
	onCommit,
	name,
	subtle = false,
}: {
	label: string;
	value: number;
	min: number;
	max: number;
	/** `left`: the pane left of the divider grows as it moves right. */
	side: "left" | "right";
	onChange: (value: number) => void;
	/** After a drag or a key: the value to keep. */
	onCommit: (value: number) => void;
	name: string;
	/** Keeps the divider line transparent at rest when adjacent to a bordered inset sheet. */
	subtle?: boolean;
}) {
	const drag = useRef<{ x: number; start: number; last: number } | null>(null);
	const clamp = (next: number) => Math.round(Math.min(max, Math.max(min, next)));

	const down = (event: PointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		drag.current = { x: event.clientX, start: value, last: value };
	};
	const move = (event: PointerEvent<HTMLDivElement>) => {
		const state = drag.current;
		if (!state) return;
		const delta = event.clientX - state.x;
		state.last = clamp(state.start + (side === "left" ? delta : -delta));
		onChange(state.last);
	};
	const up = () => {
		const state = drag.current;
		drag.current = null;
		if (state) onCommit(state.last);
	};
	const key = (event: KeyboardEvent<HTMLDivElement>) => {
		const next = splitterKeySize(event, { value, min, max, side });
		if (next === undefined) return;
		event.preventDefault();
		onCommit(next);
	};

	return (
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label={label}
			aria-valuenow={value}
			aria-valuemin={min}
			aria-valuemax={max}
			tabIndex={0}
			onPointerDown={down}
			onPointerMove={move}
			onPointerUp={up}
			onPointerCancel={up}
			onKeyDown={key}
			className={cn(
				// A 1px rule with a wider hit area over it.
				"relative z-10 -mx-[3px] w-[7px] shrink-0 cursor-col-resize touch-none",
				subtle
					? "outline-none before:absolute before:inset-y-3 before:left-[3px] before:w-px before:bg-transparent before:transition-colors hover:before:bg-line-strong focus-visible:before:w-[2px] focus-visible:before:bg-blue-glyph"
					: SPLITTER_LINE,
			)}
			data-splitter={name}
		/>
	);
}
