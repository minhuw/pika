/** Where columns and rows are. Column 0 is frozen, so it always counts as visible. */

export const ROW_HEIGHT = 28;
export const HEADER_HEIGHT = 28;
export const SUMMARY_HEIGHT = 28;
export const GUTTER_WIDTH = 56;
export const MIN_COLUMN_WIDTH = 60;
export const MAX_COLUMN_WIDTH = 800;

export const clampWidth = (width: number): number => Math.round(Math.max(MIN_COLUMN_WIDTH, Math.min(width, MAX_COLUMN_WIDTH)));

export interface Viewport {
	top: number;
	left: number;
	width: number;
	height: number;
}

/** The left edge of every column after the gutter, and at the end the full width. */
export function columnOffsets(widths: readonly number[]): number[] {
	const offsets = [GUTTER_WIDTH];
	for (const width of widths) offsets.push(offsets.at(-1)! + width);
	return offsets;
}

/** The column under a position in the content; the nearest one outside of it. */
export function columnAt(offsets: readonly number[], x: number): number {
	let low = 0;
	let high = offsets.length - 2;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if (offsets[middle]! <= x) low = middle;
		else high = middle - 1;
	}
	return low;
}

export interface Span {
	from: number;
	/** Exclusive. */
	to: number;
}

/** The scrolling columns to draw, without the frozen one. */
export function visibleColumns(offsets: readonly number[], { left, width }: Viewport, overscan: number): Span {
	const count = offsets.length - 1;
	if (count <= 1) return { from: count, to: count };
	const frozen = offsets[1]!;
	return {
		from: Math.max(1, columnAt(offsets, left + frozen) - overscan),
		to: Math.min(count, columnAt(offsets, left + width) + 1 + overscan),
	};
}

export const bodyHeight = ({ height }: Viewport): number => Math.max(ROW_HEIGHT, height - HEADER_HEIGHT - SUMMARY_HEIGHT);

/** The lines of which something is on screen; see `lines.ts`. */
export function visibleLines(viewport: Viewport, total: number): Span {
	const from = Math.min(total, Math.max(0, Math.floor(viewport.top / ROW_HEIGHT)));
	return { from, to: Math.min(total, Math.max(from, Math.ceil((viewport.top + bodyHeight(viewport)) / ROW_HEIGHT))) };
}

/** Wider than what is visible, and in steps, so that a small scroll changes nothing. */
export function widen({ from, to }: Span, total: number, margin: number, stepSize: number): Span {
	return {
		from: Math.max(0, Math.floor((from - margin) / stepSize) * stepSize),
		to: Math.min(total, Math.ceil((to + margin) / stepSize) * stepSize),
	};
}

/** The scroll position that shows a cell with the least movement. */
export function scrollToCell(viewport: Viewport, offsets: readonly number[], line: number, col: number): { top: number; left: number } {
	const y = line * ROW_HEIGHT;
	const height = bodyHeight(viewport);
	const top = y < viewport.top ? y : y + ROW_HEIGHT > viewport.top + height ? y + ROW_HEIGHT - height : viewport.top;
	if (col === 0) return { top, left: viewport.left };
	const frozen = offsets[1]!;
	const start = offsets[col]!;
	const end = offsets[col + 1]!;
	const right = viewport.left + viewport.width;
	const left =
		start < viewport.left + frozen || end - start > viewport.width - frozen
			? start - frozen
			: end > right
				? end - viewport.width
				: viewport.left;
	return { top, left };
}

/**
 * How far something that begins at a cell and is larger than it slides back, along one axis, to end before `limit`. At most until its end is
 * that of the cell, so that it never leaves the cell, also when that is scrolled away.
 */
export const shiftInside = (start: number, size: number, cell: number, limit: number): number =>
	Math.min(0, Math.max(limit - start - size, cell - size));

/** The gap a dragged column falls into, as the index of the column after it. The frozen column stays first. */
export function dropIndex(offsets: readonly number[], x: number): number {
	const at = columnAt(offsets, x);
	const middle = (offsets[at]! + offsets[at + 1]!) / 2;
	return Math.max(1, x < middle ? at : at + 1);
}

/**
 * How many rows the view moves with a new order, so that it stays on what was visible: `before` are the visible rows
 * with their old places, `after` the new ones. The first row that is left counts, but not one that was moved out of
 * its surroundings: the view would follow it to the other end of the table. An open cell (`caret`) comes first.
 */
export function rowShift(
	before: readonly { rowId: string; index: number }[],
	after: readonly { rowId: string; index: number | null }[],
	caret?: string,
): number {
	const old = new Map(before.map((item) => [item.rowId, item.index]));
	const left = after.flatMap(({ rowId, index }) => {
		const was = old.get(rowId);
		return index === null || was === undefined ? [] : [{ rowId, index, shift: index - was }];
	});
	const near = left.find((item, i) => i + 1 < left.length && Math.abs(left[i + 1]!.index - item.index) <= before.length);
	return (left.find((item) => item.rowId === caret) ?? near ?? left[0])?.shift ?? 0;
}
