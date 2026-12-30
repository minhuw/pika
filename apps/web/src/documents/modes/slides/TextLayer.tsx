import { layoutElementText, layoutTable, type SlideElement, type TableElement, type Theme, textBox } from "@pika/docs-slides";
import { TextField, type TextPlace } from "../../canvas/TextField";
import type { Box } from "./geometry";
import { type Editing, editedStyle, type SlidesView } from "./view";

/** Where the text of an element, or of one cell, is laid out. */
export function textPlace(el: SlideElement, cell: string | undefined, theme: Theme): TextPlace | null {
	if (el.type === "text" || el.type === "shape") {
		const box = textBox(el);
		return { layout: layoutElementText(el, theme), x: box.x, y: box.y };
	}
	if (el.type !== "table") return null;
	const table = layoutTable(el, theme);
	const found = table.cells.find((entry) => entry.key === cell);
	return found ? { layout: found.layout, x: table.xs[found.col]!, y: table.ys[found.row]! } : null;
}

/** The box of a cell inside its table. */
export function cellBox(el: TableElement, cell: string, theme: Theme): Box | null {
	const { xs, ys, cells } = layoutTable(el, theme);
	const found = cells.find((entry) => entry.key === cell);
	if (!found) return null;
	const [x, y] = [xs[found.col]!, ys[found.row]!];
	return { x, y, w: xs[found.col + 1]! - x, h: ys[found.row + 1]! - y };
}

/** The text of an element or cell while it is edited. */
export function TextLayer({
	view,
	el,
	editing,
	standby,
	theme,
	scale,
	onKeyDown,
}: {
	view: SlidesView;
	el: SlideElement;
	editing: Editing;
	/** The element is only selected, and its text waits for the first letter. */
	standby: boolean;
	theme: Theme;
	scale: number;
	onKeyDown: (event: React.KeyboardEvent) => void;
}) {
	const { id, cell } = editing;
	if (!("style" in el)) return null;
	const nextCell = (by: 1 | -1): void => {
		if (el.type !== "table" || !cell) return;
		const keys = el.rows.flatMap((row) => el.cols.map((col) => `${row.id}:${col.id}`));
		const index = keys.indexOf(cell) + by;
		if (index === keys.length) {
			view.addTableLine("rows", false);
			const table = view.elements()[0];
			if (table?.type === "table") view.edit({ id, cell: `${table.rows.at(-1)!.id}:${table.cols[0]!.id}` }, "all");
		} else if (keys[index]) view.edit({ id, cell: keys[index] }, "all");
	};
	return (
		<TextField
			host={view}
			standby={standby}
			onWake={() => view.set({ editing })}
			textKey={`${id}/${cell ?? ""}`}
			ytext={() => view.textOf({ id, cell })}
			el={el}
			place={textPlace(el, cell, theme)}
			style={editedStyle(el, cell)}
			theme={theme}
			scale={scale}
			label={cell ? "Cell text" : "Text on the slide"}
			onTab={el.type === "table" ? nextCell : undefined}
			onKeyDown={onKeyDown}
		/>
	);
}
