/**
 * Keeps an open field in the part of its scroller that can be seen. It opens downwards from its cell, and slides up, or to the left, only
 * as far as it has to. Nothing is scrolled: a table that is shorter than the window has nothing to scroll, and room made for an open field
 * would be gone when it closes, so the rows would jump. The field stays the same element at the same place in the page, because anything
 * else would end a composition; only its `transform` changes.
 */
import { type RefObject, useLayoutEffect, useRef } from "react";
import { shiftInside } from "../geometry";

/** Also the class of both fields, which limits them before this looks: a field that was higher for a moment has lost how far it was scrolled. */
const FIELD_HEIGHT = 240;

export interface Surroundings {
	scroller: HTMLElement;
	/** What can be seen of the scroller, in coordinates of the window. */
	area: { left: number; top: number; right: number; bottom: number };
	/** The size of the cell, whose upper left corner is that of the parent of the field. */
	cell: { width: number; height: number };
}

export function useKeptInside(
	field: RefObject<HTMLTextAreaElement | null>,
	open: boolean,
	find: (field: HTMLTextAreaElement) => Surroundings | null,
): void {
	const latest = useRef(find);
	const placing = useRef<(() => void) | undefined>(undefined);
	useLayoutEffect(() => {
		latest.current = find;
	});
	useLayoutEffect(() => {
		const element = field.current;
		const scroller = open && element ? latest.current(element)?.scroller : undefined;
		if (!element || !scroller) return;
		const place = () => {
			const around = latest.current(element);
			if (!around) return;
			const { area, cell } = around;
			element.style.maxHeight = `${Math.max(cell.height, Math.min(FIELD_HEIGHT, area.bottom - area.top))}px`;
			const { left, top } = element.parentElement!.getBoundingClientRect();
			const x = shiftInside(left, element.offsetWidth, cell.width, area.right);
			const y = shiftInside(top, element.offsetHeight, cell.height, area.bottom);
			const next = x === 0 && y === 0 ? "" : `translate(${x}px, ${y}px)`;
			if (element.style.transform !== next) element.style.transform = next;
		};
		/** At the limit of its height the field scrolls inside. The browser leaves a few pixels of the last line out, and all of it on opening. */
		const showEnd = () => {
			const { selectionStart, value } = element;
			if (selectionStart === value.length) element.scrollTop = element.scrollHeight;
		};
		// The browser scrolls to the caret when the text has grown and before the field is in its place. Then the rows would have moved.
		let held: { top: number; left: number } | undefined;
		const onBeforeInput = () => {
			const around = latest.current(element);
			if (!around) return;
			const { area, cell } = around;
			const { left, top } = element.parentElement!.getBoundingClientRect();
			const seen = top >= area.top - 1 && top + cell.height <= area.bottom + 1 && left >= area.left - 1 && left < area.right;
			held = seen ? { top: scroller.scrollTop, left: scroller.scrollLeft } : undefined;
		};
		const onInput = () => {
			if (held && scroller.scrollTop !== held.top) scroller.scrollTop = held.top;
			if (held && scroller.scrollLeft !== held.left) scroller.scrollLeft = held.left;
			held = undefined;
			place();
			showEnd();
		};
		place();
		showEnd();
		placing.current = place;
		const observer = new ResizeObserver(place);
		observer.observe(element);
		observer.observe(scroller);
		element.addEventListener("beforeinput", onBeforeInput);
		element.addEventListener("input", onInput);
		scroller.addEventListener("scroll", place, { passive: true });
		return () => {
			placing.current = undefined;
			observer.disconnect();
			element.removeEventListener("beforeinput", onBeforeInput);
			element.removeEventListener("input", onInput);
			scroller.removeEventListener("scroll", place);
			element.style.transform = "";
			element.style.maxHeight = "";
		};
	}, [field, open]);
	// The cell can have another place after any rendering, as the frozen column has after a scroll.
	useLayoutEffect(() => placing.current?.());
}
